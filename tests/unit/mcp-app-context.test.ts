import { describe, expect, it } from 'vitest'
import { clearMcpAppContext, setMcpAppModelContext, takeMcpAppContextPrompt } from '../../src/main/mcp-app-context'

describe('应用报给 AI 的状态（ui/update-model-context）', () => {
  it('只带最新一份，带过一次就不再重复', () => {
    setMcpAppModelContext('c1', 'b:map', 'maps · show_map', [{ type: 'text', text: '看的是上海' }])
    setMcpAppModelContext('c1', 'b:map', 'maps · show_map', [{ type: 'text', text: '看的是杭州' }], { zoom: 12 })
    const prompt = takeMcpAppContextPrompt('c1')
    expect(prompt).toContain('应用「maps · show_map」')
    expect(prompt).toContain('看的是杭州')
    expect(prompt).toContain('{"zoom":12}')
    expect(prompt).not.toContain('上海')
    expect(takeMcpAppContextPrompt('c1')).toBe('')
    clearMcpAppContext('c1')
  })

  it('别的对话看不到，空更新会说一句已清空', () => {
    setMcpAppModelContext('c2', 'b:x', 'x · y', [{ type: 'text', text: 'secret' }])
    expect(takeMcpAppContextPrompt('c3')).toBe('')
    expect(takeMcpAppContextPrompt('c2')).toContain('secret')
    setMcpAppModelContext('c2', 'b:x', 'x · y')
    expect(takeMcpAppContextPrompt('c2')).toContain('清空')
    clearMcpAppContext('c2')
  })

  it('同一份状态再报一遍不重复带（整页的应用换对话时会原样再报）', () => {
    setMcpAppModelContext('c5', 'b:x', 'x · y', [{ type: 'text', text: '选中了第 3 行' }])
    expect(takeMcpAppContextPrompt('c5')).toContain('第 3 行')
    setMcpAppModelContext('c5', 'b:x', 'x · y', [{ type: 'text', text: '选中了第 3 行' }])
    expect(takeMcpAppContextPrompt('c5')).toBe('')
    setMcpAppModelContext('c5', 'b:x', 'x · y', [{ type: 'text', text: '选中了第 4 行' }])
    expect(takeMcpAppContextPrompt('c5')).toContain('第 4 行')
    clearMcpAppContext('c5')
  })

  it('过长的状态截断，不会把上下文撑爆', () => {
    setMcpAppModelContext('c4', 'b:big', 'big · app', [{ type: 'text', text: 'x'.repeat(20_000) }])
    expect(takeMcpAppContextPrompt('c4').length).toBeLessThan(4300)
    clearMcpAppContext('c4')
  })
})
