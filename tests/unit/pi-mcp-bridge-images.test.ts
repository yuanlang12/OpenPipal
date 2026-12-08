import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 沙箱里调用的 MCP 工具返回图片时，图片要作为 image 内容附在这次 mcp_execute 的工具结果里
 * 交给模型（外部应用经 ACP 注入的课堂工具靠截图让模型核对板书）。
 * 守三件事：图真的进了结果、超限时说清楚而不是悄悄丢、只回文字的工具一个字节都不变。
 */
const mocks = vi.hoisted(() => ({
  callMcpTool: vi.fn(),
  callMcpToolStructured: vi.fn(),
  getMcpToolUi: vi.fn(),
  executeInQuickJS: vi.fn()
}))

vi.mock('../../src/main/mcp-manager', () => ({
  searchMcpTools: vi.fn(() => []),
  callMcpTool: mocks.callMcpTool,
  callMcpToolStructured: mocks.callMcpToolStructured,
  describeMcpTool: vi.fn(() => 'schema'),
  isMcpTool: vi.fn(() => true),
  getMcpTools: vi.fn(() => [{ name: 'preview_board', description: 'preview', parameters: {} }]),
  getMcpToolUi: mocks.getMcpToolUi,
  resolveMcpToolServerIdentity: vi.fn(() => ({ serverName: 'classroom', serverBinding: 'binding-1' })),
  extractTextFromContentBlocks: vi.fn(() => '')
}))

vi.mock('../../src/main/pi-security', () => ({
  MCP_PERMISSION_TIMEOUT_MS: 3_600_000,
  classifyToolRisk: vi.fn(() => ({ level: 'safe', reason: 'read only' })),
  requestUserConfirmation: vi.fn()
}))

vi.mock('../../src/main/quickjs-sandbox', () => ({
  QUICKJS_DEFAULT_CPU_TIMEOUT_MS: 30_000,
  executeInQuickJS: mocks.executeInQuickJS,
  utf8ByteLength: (value: string) => Buffer.byteLength(value, 'utf8'),
  serializedUtf8ByteLength: (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8'),
  truncateUtf8WithMarker: (value: string, maxBytes: number, label: string) => (
    Buffer.byteLength(value, 'utf8') <= maxBytes ? value : `${value.slice(0, 16)}…[${label} truncated]…`
  )
}))

const {
  buildMcpBridgeTools,
  MCP_TOOL_IMAGE_MAX_COUNT,
  MCP_TOOL_IMAGE_MAX_TOTAL_BYTES
} = await import('../../src/main/pi-mcp-bridge')

type Image = { mimeType: string; data: string }
type Block = { type: string; text?: string; data?: string; mimeType?: string }

/** 模拟一个工具：回一段文字，并把图片交到桥给的出参里（真实 callMcpTool 的约定） */
function toolReturns(byTool: Record<string, { text: string; images: Image[] }>): void {
  mocks.callMcpTool.mockImplementation(async (toolName: string, _args, _conv, _signal, _scope, imagesOut?: Image[]) => {
    const reply = byTool[toolName]
    imagesOut?.push(...reply.images)
    return reply.text
  })
}

/** 沙箱里依次调这些工具，把每次的返回值 console.log 出来 */
function sandboxCalls(...toolNames: string[]): void {
  mocks.executeInQuickJS.mockImplementation(async (_code, toolsApi) => {
    const logs: string[] = []
    for (const name of toolNames) logs.push(await toolsApi.call(name, {}))
    return { logs, elapsedMs: 1 }
  })
}

async function run(): Promise<{ text: string; images: Block[]; content: Block[]; details: any }> {
  const tool = buildMcpBridgeTools(undefined, 'image-conversation')[0]
  const result = await tool.execute('call-1', { code: 'tools.call(...)' }, new AbortController().signal)
  const content = result.content as Block[]
  return {
    text: content[0].text || '',
    images: content.filter(block => block.type === 'image'),
    content,
    details: result.details
  }
}

const png = (data: string): Image => ({ mimeType: 'image/png', data })

describe('mcp_execute：工具返回的图片交给模型', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getMcpToolUi.mockReturnValue(null)
  })

  it('把图片作为 image 内容附在工具结果里，并在开头说明几张、各来自哪个工具', async () => {
    toolReturns({
      preview_board: { text: '{"status":"ok"}', images: [png('AAAA'), png('BBBB')] },
      preview_scene: { text: '{"scene":3}', images: [png('CCCC')] }
    })
    sandboxCalls('preview_board', 'preview_scene')

    const { text, images, details } = await run()

    expect(images).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'image', mimeType: 'image/png', data: 'BBBB' },
      { type: 'image', mimeType: 'image/png', data: 'CCCC' }
    ])
    expect(text).toContain('附图 3 张')
    expect(text).toContain('第 1–2 张来自 preview_board')
    expect(text).toContain('第 3 张来自 preview_scene')
    // 说明排在工具日志前面：文字再长被截断，这句也还在
    expect(text.indexOf('附图 3 张')).toBeLessThan(text.indexOf('{"status":"ok"}'))
    expect(details.displayResult).toContain('附图 3 张')
    // base64 不进给人看的文字，也不进 details
    expect(JSON.stringify(details)).not.toContain('AAAA')
    expect(text).not.toContain('AAAA')
  })

  it('沙箱拿到的文字原样不动，代码照常能 JSON 解析', async () => {
    toolReturns({ preview_board: { text: '{"status":"ok"}', images: [png('AAAA')] } })
    let seen = ''
    mocks.executeInQuickJS.mockImplementation(async (_code, toolsApi) => {
      seen = await toolsApi.call('preview_board', {})
      return { logs: [], elapsedMs: 1 }
    })

    await run()

    expect(seen).toBe('{"status":"ok"}')
    expect(JSON.parse(seen)).toEqual({ status: 'ok' })
  })

  it('工具只回图片时，沙箱拿到一句占位而不是一段 base64', async () => {
    toolReturns({ preview_board: { text: '', images: [png('AAAA'), png('BBBB')] } })
    sandboxCalls('preview_board')

    const { text, images } = await run()

    expect(images).toHaveLength(2)
    expect(text).toContain('preview_board 只返回了图片，共 2 张')
    expect(text).not.toContain('AAAA')
  })

  it('超过张数上限：只附前面的，剩下的写明没附上', async () => {
    const many = Array.from({ length: MCP_TOOL_IMAGE_MAX_COUNT + 2 }, (_, index) => png(`IMG${index}`))
    toolReturns({ preview_board: { text: 'ok', images: many } })
    sandboxCalls('preview_board')

    const { text, images } = await run()

    expect(images).toHaveLength(MCP_TOOL_IMAGE_MAX_COUNT)
    expect(images[0].data).toBe('IMG0')
    expect(text).toContain(`附图 ${MCP_TOOL_IMAGE_MAX_COUNT} 张`)
    expect(text).toContain('有 2 张图片没附上')
    expect(text).toContain(`preview_board 的第 ${MCP_TOOL_IMAGE_MAX_COUNT + 1} 张`)
    expect(text).toContain(`一次调用最多附 ${MCP_TOOL_IMAGE_MAX_COUNT} 张`)
  })

  it('超过总字节上限：装得下的照附，装不下的写明大小和原因', async () => {
    const big = 'A'.repeat(Math.floor(MCP_TOOL_IMAGE_MAX_TOTAL_BYTES * 0.6))
    toolReturns({ preview_board: { text: 'ok', images: [png(big), png(big), png('SMALL')] } })
    sandboxCalls('preview_board')

    const { text, images } = await run()

    // 第 2 张装不下被跳过，后面那张小的仍然附上
    expect(images.map(image => image.data?.length)).toEqual([big.length, 5])
    expect(images.reduce((total, image) => total + (image.data?.length || 0), 0))
      .toBeLessThanOrEqual(MCP_TOOL_IMAGE_MAX_TOTAL_BYTES)
    expect(text).toContain('附图 2 张')
    expect(text).toContain('有 1 张图片没附上：preview_board 的第 2 张')
    expect(text).toContain('超过一次调用 2 MB 的附图总量')
  })

  it('模型接口不收的图片格式不附，并说明原因', async () => {
    toolReturns({
      preview_board: { text: 'ok', images: [{ mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }, png('AAAA')] }
    })
    sandboxCalls('preview_board')

    const { text, images } = await run()

    expect(images).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }])
    expect(text).toContain('格式是 image/svg+xml，只能附 PNG / JPEG / GIF / WebP')
  })

  it('沙箱代码中途报错，已经拿到的图片照样交给模型', async () => {
    toolReturns({ preview_board: { text: 'ok', images: [png('AAAA')] } })
    mocks.executeInQuickJS.mockImplementation(async (_code, toolsApi) => {
      await toolsApi.call('preview_board', {})
      return { logs: [], error: 'ReferenceError: x is not defined', elapsedMs: 1 }
    })

    const { text, images, details } = await run()

    expect(details.isError).toBe(true)
    expect(images).toHaveLength(1)
    expect(text).toContain('附图 1 张')
    expect(text).toContain('[错误] ReferenceError')
  })

  it('只回文字的工具：结果和原来一个字节不差，没有任何附图说明', async () => {
    toolReturns({ preview_board: { text: 'plain text result', images: [] } })
    sandboxCalls('preview_board')

    const { content, details } = await run()

    expect(content).toEqual([{ type: 'text', text: 'plain text result' }])
    expect(details.displayResult).toBe('plain text result')
  })

  it('MCP App 内联 UI 那条路不收图片：图留给界面，结果里只有文字', async () => {
    mocks.getMcpToolUi.mockReturnValue({
      serverName: 'classroom',
      serverBinding: 'binding-1',
      toolName: 'preview_board',
      resourceUri: 'ui://board',
      html: '<p>board</p>'
    })
    mocks.callMcpToolStructured.mockResolvedValue({
      content: [{ type: 'text', text: 'ui text' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }]
    })
    sandboxCalls('preview_board')

    const { content, details } = await run()

    expect(content.filter(block => block.type === 'image')).toEqual([])
    expect(details.mcpAppInline.contentBlocks).toHaveLength(2)
    expect(mocks.callMcpTool).not.toHaveBeenCalled()
  })
})
