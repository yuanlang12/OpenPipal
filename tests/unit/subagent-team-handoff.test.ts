/**
 * 项目（团队）对话里请的子 agent（所有者 2026-12-01：项目里没有成员，独立验收是请 verifier 档位）：
 * 帮手在这个项目的范围里跑——安全租户和 OS 沙箱按项目（能读 teams/<id>/、只能写 memory/ 与 shared/），
 * 工具 = 档位白名单 ∩ 项目的工具边界，项目规则照样过、天花板照样压，工作目录 = 父级本轮的；深度 1 由黑名单保证。
 * 普通对话里的档位照旧：不装规则、不收窄，只过安全员。以前这里测的是"交接给团队成员"，那条路删了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  scope: null as null | Record<string, unknown>,
  workspaces: new Map<string, any>(),
  toolsConfigs: new Map<string, any>(),
  agentOptions: [] as any[],
  productOptions: [] as any[],
  filterOptions: [] as any[],
  securityHooks: [] as Array<{ scope: any; tier: any }>,
  authorizers: [] as any[],
  hookScopes: [] as any[],
  executionArgs: [] as any[][],
  hooks: [] as any[],
  mcpFilters: [] as Array<string[] | undefined>,
  skillWorkspaces: [] as Array<string | undefined>,
  profiles: new Map<string, any>(),
  /** 假 Agent 在"跑"的时候替我们调 beforeToolCall：规则与授权看的生命周期信号只在这段时间有效 */
  probeCalls: [] as any[],
  probeResults: [] as any[]
}))

vi.mock('@earendil-works/pi-agent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-agent-core')>()
  return {
    ...actual,
    Agent: class FakeAgent {
      constructor(private readonly options: any) { state.agentOptions.push(options) }
      subscribe(): () => void { return () => undefined }
      async prompt(): Promise<void> {
        for (const call of state.probeCalls) {
          state.probeResults.push(await this.options.beforeToolCall(call, new AbortController().signal))
        }
      }
      async waitForIdle(): Promise<void> {}
      abort(): void {}
    }
  }
})
vi.mock('../../src/main/subagent-manager', () => ({ getSubagentProfile: (name: string) => state.profiles.get(name) }))
vi.mock('../../src/main/agent-runtime/pi-core-skills', () => ({
  loadPiCoreSkillCatalog: async (o: { workspaceId?: string }) => { state.skillWorkspaces.push(o.workspaceId); return { promptSection: '', skills: [] } }
}))
vi.mock('../../src/main/agent-workspace-store', () => ({
  readToolsConfig: (id: string) => state.toolsConfigs.get(id) ?? {},
  getWorkspace: (id: string) => state.workspaces.get(id) ?? null
}))
vi.mock('../../src/main/team-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/team-store')>()
  return { ...actual, resolveTeamScope: () => state.scope }
})
vi.mock('../../src/main/config-manager', () => ({
  getWorkingDir: () => '/global',
  resolveAuxThinkingLevel: (mc: { supportsThinking?: boolean }) => (mc?.supportsThinking ? 'low' : 'off'),
  listModelPresets: () => [],
  loadConfig: () => ({}),
  getModelPresetFull: () => undefined,
  buildModelFromConfig: (config: any) => ({ id: config.model, provider: 'openai-compatible' }),
  ensurePiApiKeyFor: vi.fn(),
  resolveConversationModelConfig: () => ({ source: 'global', config: { provider: 'openai-compatible', model: 'm', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', supportsThinking: true } }),
  withSessionStreamOptions: (stream: unknown) => stream,
  createModelPayloadAdapter: () => (payload: unknown) => payload
}))
vi.mock('../../src/main/openpipal-product-tools', () => ({
  AskUserResolver: class AskUserResolver {},
  buildOpenPipalProductTools: (_s: string, _r: unknown, options: any) => { state.productOptions.push(options); return [{ name: 'read' }, { name: 'subagent' }, { name: 'ask_user' }] },
  filterOpenPipalTools: (tools: unknown[], options: any) => { state.filterOptions.push(options); return tools }
}))
vi.mock('../../src/main/pi-mcp-bridge', () => ({ buildMcpBridgeTools: (filter?: string[]) => { state.mcpFilters.push(filter); return [] } }))
vi.mock('../../src/main/agent-runtime/pi-core-execution-tools', () => ({
  buildPiCoreExecutionTools: (...args: any[]) => { state.executionArgs.push(args); return { tools: [], executeCode: vi.fn(), toolContext: {}, dispose: async () => undefined } }
}))
vi.mock('../../src/main/pi-security', () => ({
  createSecurityHook: (_c: unknown, _h: unknown, scope: any, tier: any) => { state.securityHooks.push({ scope, tier }); return vi.fn() },
  authorizeToolCall: vi.fn(async () => undefined),
  writeHookBlockAudit: vi.fn()
}))
// 项目里的帮手走与主链路同一份组合（规则 → 安全员）：授权器记下拿到的范围与档位，组合函数用真的
vi.mock('../../src/main/agent-runtime/pi-core-tool-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent-runtime/pi-core-tool-adapter')>()
  return {
    ...actual,
    PiCoreToolAuthorizer: class FakeAuthorizer {
      constructor(options: any) { state.authorizers.push(options) }
      async authorize(): Promise<undefined> { return undefined }
    }
  }
})
vi.mock('../../src/main/hooks/hook-registry', () => ({
  loadActiveHooks: async (_o: unknown, scope: any) => { state.hookScopes.push(scope); return { hooks: state.hooks, failures: [], report: state.hooks.map((h: any) => ({ id: h.id, source: { kind: 'team', id: 't', name: 'x' }, file: h.file, description: h.description, status: 'ok', events: ['tool_call'] })) } },
  formatHookStatusForPrompt: (report: any[]) => (report.length ? `<rules>${report.map(r => r.description).join(',')}</rules>` : '')
}))
vi.mock('../../src/main/context-window-policy', () => ({ createStableContextTransform: () => vi.fn() }))
vi.mock('../../src/main/isolated-stream-signal', () => ({ isolatedStreamSimple: vi.fn(), isolatedChildStreamSimple: vi.fn() }))
vi.mock('../../src/main/scheduler', () => ({}))

import { runChildAgent } from '../../src/main/subagent-runner'

const PARENT_PAL = 'pal-parent'
const TASK_FOLDER = '/teams/team-1/shared/做海报-ab12'

describe('项目对话里请的子 agent', () => {
  beforeEach(() => {
    state.scope = {
      teamId: 'team-1', name: '教研组', tier: 'auto', approvers: [], handoffBudget: 6,
      workingDir: '/teams/team-1/shared', sharedDir: '/teams/team-1/shared', charters: [{ label: '教研组', body: '章程。' }],
      memoryIndexes: [], memoryWriteDir: '/teams/team-1/memory', toolsConfig: { mcpServers: ['y', 'z'], disabledTools: ['web_search'] }, rulesDirs: []
    }
    state.profiles.set('verifier', { name: 'verifier', description: '验收帮手', tools: ['render_artifact', 'read', 'bash'], maxTurns: 30, systemPrompt: '你是 OpenPipal 的「验收帮手」。', filePath: '/x/verifier.md', builtIn: false })
    state.profiles.set('explorer', { name: 'explorer', description: '侦察', systemPrompt: '你是侦察 subagent。', filePath: '/x/explorer.md', builtIn: false })
    state.toolsConfigs.set(PARENT_PAL, { mcpServers: ['x'], disabledTools: ['bash'] })
    state.agentOptions.length = 0; state.productOptions.length = 0; state.filterOptions.length = 0
    state.securityHooks.length = 0; state.mcpFilters.length = 0; state.skillWorkspaces.length = 0
    state.authorizers.length = 0; state.hookScopes.length = 0; state.hooks = []; state.executionArgs.length = 0
    state.probeCalls = []; state.probeResults = []
  })

  it('在项目的范围里跑：档位提示词；工具 = 档位白名单 ∩ 项目边界；租户、沙箱、规则都按这个项目；工作目录是父级的；思考按模型给', async () => {
    const result = await runChildAgent({ profile: 'verifier', teamId: 'team-1', task: '验 ACCEPTANCE.md 第 1–6 条', conversationId: 'conv-1', workingDir: TASK_FOLDER })
    expect(result.profileName).toBe('verifier')
    expect(result).not.toHaveProperty('palId')
    const prompt: string = state.agentOptions[0].initialState.systemPrompt
    expect(prompt).toContain('你是 OpenPipal 的「验收帮手」。')
    expect(state.agentOptions[0].initialState.thinkingLevel).toBe('low')
    // 项目对话没有 Pal：技能、工具配置都不按哪个 Pal 取
    expect(state.skillWorkspaces).toEqual([undefined])
    expect(state.productOptions[0]).toMatchObject({ workingDir: TASK_FOLDER, disabledTools: ['web_search'] })
    expect(state.productOptions[0].workspaceId).toBeUndefined()
    expect(state.mcpFilters).toEqual([['y', 'z']])
    // 安全员：项目的身份（能读这个项目的 teams/<id>/、只能写 memory/ 与 shared/）
    expect(state.securityHooks).toEqual([])
    expect(state.authorizers).toEqual([{ conversationId: 'conv-1', scope: { workspaceId: undefined, workingDir: TASK_FOLDER, teamId: 'team-1' }, tier: undefined }])
    // OS 沙箱的租户墙按同一份身份加
    expect(state.executionArgs).toEqual([[TASK_FOLDER, {}, undefined, { workspaceId: undefined, teamId: 'team-1' }]])
    // 项目规则照样装
    expect(state.hookScopes).toEqual([{ workspaceId: undefined, teamId: 'team-1' }])
    // 深度 1：拿不到 subagent，也不能问用户；再按档位白名单收
    const toolNames = state.agentOptions[0].initialState.tools.map((t: any) => t.name)
    expect(toolNames).toEqual(['read'])
  })

  it('项目天花板 readonly 压到帮手的工具与安全钩子上', async () => {
    state.scope = { ...state.scope!, tier: 'readonly' }
    await runChildAgent({ profile: 'verifier', teamId: 'team-1', task: 't', conversationId: 'conv-1', workingDir: '/w' })
    expect(state.productOptions[0].permissionTier).toBe('readonly')
    expect(state.filterOptions[0].permissionTier).toBe('readonly')
    expect(state.authorizers[0].tier).toBe('readonly')
  })

  it('项目规则对帮手生效（带频道）：规则拦下的调用到不了安全员；清单进帮手的系统提示', async () => {
    state.hooks = [{
      id: 'team:team-1/no-bash', pluginName: 'team:team-1', file: '/teams/team-1/rules/no-bash.ts', description: '项目里不许跑 bash',
      handlers: { tool_call: [(event: any) => (event.toolName === 'bash' ? { block: true, reason: 'no' } : undefined)], tool_result: [], before_agent_start: [], agent_end: [] }
    }]
    state.scope = { ...state.scope!, channel: '批改' }
    state.probeCalls = [
      { toolCall: { id: 'c1', name: 'bash', arguments: {} }, args: { command: 'ls' } },
      { toolCall: { id: 'c2', name: 'read', arguments: {} }, args: { path: '/w/a' } }
    ]
    await runChildAgent({ profile: 'verifier', teamId: 'team-1', channel: '批改', task: 't', conversationId: 'conv-1', workingDir: '/w' })
    expect(state.hookScopes).toEqual([{ workspaceId: undefined, teamId: 'team-1', channel: '批改' }])
    expect(state.agentOptions[0].initialState.systemPrompt).toContain('<rules>项目里不许跑 bash</rules>')
    const [blocked, allowed] = state.probeResults
    expect(blocked?.block).toBe(true)
    expect(blocked?.reason).toContain('项目里不许跑 bash')
    expect(allowed).toBeUndefined()
  })

  it('普通对话里的档位照旧：父级 Pal 的工具配置、不装规则、不按项目收窄、只过安全员、思考关', async () => {
    await runChildAgent({ profile: 'explorer', task: 't', workspaceId: PARENT_PAL, conversationId: 'conv-2', workingDir: '/pal/w' })
    expect(state.agentOptions[0].initialState.thinkingLevel).toBe('off')
    expect(state.productOptions[0]).toMatchObject({ workspaceId: PARENT_PAL, disabledTools: ['bash'] })
    expect(state.mcpFilters).toEqual([undefined])
    expect(state.hookScopes).toEqual([])
    expect(state.authorizers).toEqual([])
    expect(state.securityHooks).toEqual([{ scope: { workspaceId: PARENT_PAL, workingDir: '/pal/w' }, tier: undefined }])
    expect(state.executionArgs).toEqual([['/pal/w', {}, undefined, { workspaceId: PARENT_PAL, teamId: undefined }]])
  })

  it('项目没了就报错、不起跑（不悄悄放宽成普通档位）；未知 profile 报错', async () => {
    state.scope = null
    await expect(runChildAgent({ profile: 'verifier', teamId: 'team-1', task: 't' })).rejects.toThrow(/项目 team-1 不存在/)
    await expect(runChildAgent({ profile: 'nope', task: 't' })).rejects.toThrow(/Unknown subagent profile/)
    expect(state.agentOptions).toHaveLength(0)
  })
})
