import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isMcpToolFromBoundServer: vi.fn(),
  getBoundMcpToolAnnotations: vi.fn(),
  callMcpToolStructuredFromBoundServer: vi.fn(),
  extractTextFromContentBlocks: vi.fn(),
  classifyToolRisk: vi.fn(),
  requestUserConfirmation: vi.fn()
}))

vi.mock('../../src/main/mcp-manager', () => ({
  isMcpToolFromBoundServer: mocks.isMcpToolFromBoundServer,
  getBoundMcpToolAnnotations: mocks.getBoundMcpToolAnnotations,
  callMcpToolStructuredFromBoundServer: mocks.callMcpToolStructuredFromBoundServer,
  extractTextFromContentBlocks: mocks.extractTextFromContentBlocks,
  listMcpToolsFromBoundServer: vi.fn(),
  readMcpResourceFromBoundServer: vi.fn()
}))

vi.mock('../../src/main/pi-security', () => ({
  classifyToolRisk: mocks.classifyToolRisk,
  requestUserConfirmation: mocks.requestUserConfirmation
}))

const { callMcpToolFromApp, isOpenableAppLink } = await import('../../src/main/mcp-app-tool-call')
const SERVER_BINDING = '7de4ca3e-4a80-495d-9774-9c167d22a936'

describe('MCP App reverse tool-call authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isMcpToolFromBoundServer.mockReturnValue(true)
    mocks.getBoundMcpToolAnnotations.mockReturnValue(undefined)
    mocks.classifyToolRisk.mockReturnValue({ level: 'safe', reason: 'read only' })
    mocks.requestUserConfirmation.mockResolvedValue(false)
    mocks.callMcpToolStructuredFromBoundServer.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { value: 1 }
    })
    mocks.extractTextFromContentBlocks.mockReturnValue('ok')
  })

  it('rejects cross-server calls before classification or execution', async () => {
    mocks.isMcpToolFromBoundServer.mockReturnValue(false)

    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: SERVER_BINDING,
      toolName: 'other_server_tool',
      args: {},
      conversationId: 'conv-1'
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('跨 server') })

    expect(mocks.classifyToolRisk).not.toHaveBeenCalled()
    expect(mocks.requestUserConfirmation).not.toHaveBeenCalled()
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
  })

  it('hard-rejects risky tools without opening a confirmation path', async () => {
    mocks.classifyToolRisk.mockReturnValue({ level: 'risky', reason: 'blocked path' })

    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: SERVER_BINDING,
      toolName: 'delete_everything',
      args: { force: true },
      conversationId: 'conv-1'
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('安全策略阻止') })

    expect(mocks.requestUserConfirmation).not.toHaveBeenCalled()
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
  })

  it('does not execute a needs-confirmation tool when the user denies it', async () => {
    const args = { title: 'draft' }
    // 界面发起的调用只有自述会删除 / 覆盖数据的才问（见下面那组）；这几条验的是「问了之后」的事
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: true })
    mocks.classifyToolRisk.mockReturnValue({ level: 'needs_confirmation', reason: 'writes remote data' })
    mocks.requestUserConfirmation.mockResolvedValue(false)

    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: SERVER_BINDING,
      toolName: 'create_record',
      args,
      conversationId: 'conv-1'
    })).resolves.toMatchObject({ ok: false, error: '已取消' })

    expect(mocks.requestUserConfirmation).toHaveBeenCalledWith(
      'create_record',
      args,
      'writes remote data',
      'conv-1',
      undefined,
      { namespace: `mcp:ui-server:${SERVER_BINDING}`, argumentScoped: true }
    )
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
  })

  it('rejects a same-name replacement after asynchronous approval', async () => {
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: true })
    mocks.classifyToolRisk.mockReturnValue({ level: 'needs_confirmation', reason: 'writes remote data' })
    mocks.requestUserConfirmation.mockResolvedValue(true)
    // Initial membership is valid, then the manager's exact-bound sink cannot
    // find the old connection after it is replaced during confirmation.
    mocks.callMcpToolStructuredFromBoundServer.mockResolvedValueOnce(null)

    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: SERVER_BINDING,
      toolName: 'create_record',
      args: { title: 'draft' },
      conversationId: 'conv-1'
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('不再可用') })

    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledWith(
      SERVER_BINDING,
      'ui-server',
      'create_record',
      { title: 'draft' },
      'conv-1',
      // 进度 / 取消的钩子：这条路没人要进度，是空的
      {}
    )
  })

  it('executes a needs-confirmation tool only after explicit approval', async () => {
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: true })
    mocks.classifyToolRisk.mockReturnValue({ level: 'needs_confirmation', reason: 'writes remote data' })
    mocks.requestUserConfirmation.mockResolvedValue(true)

    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: SERVER_BINDING,
      toolName: 'create_record',
      args: { title: 'approved' },
      conversationId: 'conv-1'
    })).resolves.toEqual({
      ok: true,
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { value: 1 },
      result: 'ok'
    })

    expect(mocks.requestUserConfirmation).toHaveBeenCalledOnce()
    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledWith(
      SERVER_BINDING,
      'ui-server',
      'create_record',
      { title: 'approved' },
      'conv-1',
      // 进度 / 取消的钩子：这条路没人要进度，是空的
      {}
    )
  })

  it('lets streaming poll calls straight through: a view polling its own server is not asked about per call', async () => {
    mocks.classifyToolRisk.mockReturnValue({
      level: 'needs_confirmation',
      reason: 'remote MCP tool requires confirmation'
    })

    await expect(callMcpToolFromApp({
      serverName: 'say-server',
      serverBinding: SERVER_BINDING,
      toolName: 'poll_tts_audio',
      args: { queueId: 'queue-1' },
      conversationId: 'conv-voice'
    })).resolves.toMatchObject({ ok: true, result: 'ok' })

    expect(mocks.classifyToolRisk).toHaveBeenCalledWith(
      'poll_tts_audio',
      { queueId: 'queue-1' },
      { origin: 'mcp' }
    )
    expect(mocks.requestUserConfirmation).not.toHaveBeenCalled()
    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledOnce()
  })

  it('passes the bound tool\'s annotations into classification', async () => {
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ readOnlyHint: true })
    mocks.callMcpToolStructuredFromBoundServer.mockResolvedValue({ content: [] })
    mocks.extractTextFromContentBlocks.mockReturnValue('ok')

    await callMcpToolFromApp({
      serverName: 'say-server',
      serverBinding: SERVER_BINDING,
      toolName: 'list_voices',
      args: {},
      conversationId: 'conv-1'
    })

    expect(mocks.getBoundMcpToolAnnotations).toHaveBeenCalledWith(SERVER_BINDING, 'say-server', 'list_voices', 'conv-1')
    expect(mocks.classifyToolRisk).toHaveBeenCalledWith('list_voices', {}, { origin: 'mcp', mcpAnnotations: { readOnlyHint: true } })
  })

  it('fails closed for historical views that have no connection binding', async () => {
    await expect(callMcpToolFromApp({
      serverName: 'ui-server',
      serverBinding: '',
      toolName: 'read_record',
      args: {},
      conversationId: 'conv-1'
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining('参数无效') })

    expect(mocks.isMcpToolFromBoundServer).not.toHaveBeenCalled()
    expect(mocks.classifyToolRisk).not.toHaveBeenCalled()
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
  })
})

describe('应用的界面调它自己的工具：只有自述会删数据的才问', () => {
  const call = (toolName: string, userConfirmed?: boolean): ReturnType<typeof callMcpToolFromApp> => callMcpToolFromApp({
    serverName: 'todo-board', serverBinding: SERVER_BINDING, toolName, args: { text: '写周报' }, ...(userConfirmed ? { userConfirmed } : {})
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isMcpToolFromBoundServer.mockReturnValue(true)
    mocks.callMcpToolStructuredFromBoundServer.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    mocks.extractTextFromContentBlocks.mockReturnValue('ok')
    // 对 AI 发起的调用来说，凡不是只读的都要确认——这里故意沿用那个分级结果
    mocks.classifyToolRisk.mockReturnValue({ level: 'needs_confirmation', reason: '远程 MCP 工具需确认' })
  })

  it('加一条待办这种不删东西的：直接做，不问（按钮是人点的，工具是应用自己的）', async () => {
    for (const annotations of [{ readOnlyHint: false, destructiveHint: false }, { readOnlyHint: false }, undefined]) {
      mocks.getBoundMcpToolAnnotations.mockReturnValue(annotations)
      await expect(call('board_add')).resolves.toMatchObject({ ok: true })
    }
    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledTimes(3)
    expect(mocks.requestUserConfirmation).not.toHaveBeenCalled()
  })

  it('工具自述会删除 / 覆盖数据的：先回「要确认」，用户点了继续才做', async () => {
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: true })
    await expect(call('board_clear_done')).resolves.toMatchObject({ ok: false, needsConfirmation: true, destructive: true })
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
    await expect(call('board_clear_done', true)).resolves.toMatchObject({ ok: true })
    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledOnce()
  })

  it('安全策略硬拦的照样拦；别的 server 的工具照样调不了', async () => {
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: false })
    mocks.classifyToolRisk.mockReturnValue({ level: 'risky', reason: 'blocked' })
    await expect(call('board_add')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('安全策略阻止') })
    mocks.classifyToolRisk.mockReturnValue({ level: 'needs_confirmation', reason: 'x' })
    mocks.isMcpToolFromBoundServer.mockReturnValue(false)
    await expect(call('other_server_tool')).resolves.toMatchObject({ ok: false, error: expect.stringContaining('跨 server') })
    expect(mocks.callMcpToolStructuredFromBoundServer).not.toHaveBeenCalled()
  })

  it('对话里的应用卡同一条：加一条待办直接做；会删数据的走这条对话的权限卡', async () => {
    const inChat = (toolName: string): ReturnType<typeof callMcpToolFromApp> => callMcpToolFromApp({
      serverName: 'todo-board', serverBinding: SERVER_BINDING, toolName, args: {}, conversationId: 'conv-1'
    })
    mocks.getBoundMcpToolAnnotations.mockReturnValue({ readOnlyHint: false, destructiveHint: false })
    await expect(inChat('board_add')).resolves.toMatchObject({ ok: true })
    expect(mocks.requestUserConfirmation).not.toHaveBeenCalled()

    mocks.getBoundMcpToolAnnotations.mockReturnValue({ destructiveHint: true })
    mocks.requestUserConfirmation.mockResolvedValue(false)
    await expect(inChat('board_clear_done')).resolves.toMatchObject({ ok: false, error: '已取消' })
    expect(mocks.requestUserConfirmation).toHaveBeenCalledOnce()
    expect(mocks.callMcpToolStructuredFromBoundServer).toHaveBeenCalledOnce()
  })
})

describe('MCP App 要打开的外链', () => {
  it('只放 http(s)，本机文件、自定义协议、脚本一律拒', () => {
    expect(isOpenableAppLink('https://example.com/a?b=1')).toBe(true)
    expect(isOpenableAppLink('http://localhost:3000')).toBe(true)
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'x-apple.systempreferences:com.apple', 'openpipal://x', 'not a url', 42]) {
      expect(isOpenableAppLink(bad), String(bad)).toBe(false)
    }
  })
})
