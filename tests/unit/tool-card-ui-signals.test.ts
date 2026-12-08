/**
 * 2026-11-06 验收撞出的三个工具卡问题，在数据源头上的保证：
 * 1. bash 输出里的颜色码整段去掉（以前只删 ESC，剩下 `[31m` 给模型和界面）；
 * 2. tool_end 带上 Agent 循环自己的失败判定，卡片不用再从文字里猜；
 * 3. edit 的改动对比随 tool_end 送到界面。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/sandbox-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/sandbox-manager')>()),
  isSandboxed: () => false
}))

const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { PiEventAdapter } = await import('../../src/main/pi-event-adapter')

let root: string
let tools: Record<string, any>
let dispose: () => Promise<void>

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-card-ui-'))
  const bundle = buildPiCoreExecutionTools(root)
  tools = Object.fromEntries(bundle.tools.map(tool => [tool.name, tool]))
  dispose = bundle.dispose
})

afterAll(async () => {
  await dispose()
  fs.rmSync(root, { recursive: true, force: true })
})

const text = (result: { content: Array<{ text?: string }> }): string => result.content.map(block => block.text ?? '').join('')

describe('bash 输出不带颜色码', () => {
  it('彩色输出只剩文字', async () => {
    const result = await tools.bash.execute('c1', { command: "printf '\\033[31m✖ red\\033[0m plain\\n'" })
    expect(text(result)).toContain('✖ red plain')
    expect(text(result)).not.toMatch(/\[\d+m/)
  })
})

describe('tool_end 带上失败判定与改动对比', () => {
  const end = (event: Record<string, unknown>) =>
    new PiEventAdapter().adapt({ type: 'tool_execution_end', toolCallId: 't1', ...event } as never)
      .find(e => e.type === 'tool_end') as Record<string, unknown> | undefined

  it('内容里写着「失败」但工具成功：isError 为 false', () => {
    const event = end({ toolName: 'update_todos', isError: false, result: { content: [{ type: 'text', text: '记下测试失败基线' }], details: {} } })
    expect(event?.isError).toBe(false)
  })

  it('工具失败：isError 为 true', () => {
    const event = end({ toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: 'Command exited with code 3' }] } })
    expect(event?.isError).toBe(true)
  })

  it('edit 成功时把改动对比原样带上', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n')
    const result = await tools.edit.execute('c2', { path: 'a.txt', edits: [{ oldText: 'two', newText: 'TWO' }] })
    const event = end({ toolName: 'edit', isError: false, result })
    expect(event?.diff).toBe(result.details.diff)
    expect(String(event?.diff)).toMatch(/^- *2 two$/m)
    expect(String(event?.diff)).toMatch(/^\+ *2 TWO$/m)
  })
})
