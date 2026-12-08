/**
 * 改项目（team）能力时的「别的 Pal 没被碰到」前后对照：7 个内置 Pal + 1 个自建 Pal，在 desktop / remote / extension / scheduler
 * 四个入口各跑一轮真 runtime（faux 模型，不花钱），把模型这一轮真正收到的系统提示词和工具表（名字 + 说明 + 参数）导出来。
 * 改之前导一份、改之后导一份，逐项 diff，应当零差异。
 *
 * 用真实落盘的对话建身份：只传 role 会全落到默认助手，对照就是假的（2026-12-02 踩过）。
 * 平时跳过；要导出时：
 *   PAL_PARITY_OUT=before npx vitest run tests/unit/pal-parity-export.test.ts
 *   PAL_PARITY_OUT=after  npx vitest run tests/unit/pal-parity-export.test.ts
 *   diff -r tests/artifacts/pal-parity/before tests/artifacts/pal-parity/after
 * 数据目录固定在 tests/artifacts/pal-parity/.home（每次重建），提示词里的这段路径和随机 id 换成占位符再落盘。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createModels, fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'

const OUT = process.env.PAL_PARITY_OUT
const ROOT = resolve(__dirname, '../artifacts/pal-parity')
const HOME = join(ROOT, '.home')
if (OUT) {
  rmSync(HOME, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  process.env.OPENPIPAL_ISOLATED_HOME = HOME
}

const state = vi.hoisted(() => ({ model: undefined as any, models: undefined as any }))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.env.OPENPIPAL_ISOLATED_HOME ?? '/tmp' }, BrowserWindow: class BrowserWindow {} }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false, getMcpTools: () => [], listMcpServers: () => [] }))
// 只换掉"真去连模型"的两处：模型对象和模型注册表都是 faux 的；提示词、工具、规则、技能全走真的
vi.mock('../../src/main/config-manager', async importOriginal => ({ ...(await importOriginal<object>()), buildModelFromConfig: () => state.model }))
vi.mock('../../src/main/agent-runtime/pi-core-models', () => ({ createOpenPipalPiCoreModels: () => state.models }))

const SOURCES = ['desktop', 'remote', 'extension', 'scheduler'] as const
const BUILTIN = ['general', 'learner', 'teacher', 'office', 'interpreter', 'design', 'coding']
const CUSTOM_PAL = 'pal-parity-0000-4000-8000-000000000001'

const normalize = (text: string): string => text
  .split(HOME).join('<HOME>')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')

describe.skipIf(!OUT)('Pal 前后对照导出', () => {
  it(`导出 ${BUILTIN.length + 1} 个 Pal × ${SOURCES.length} 个入口`, async () => {
    const dir = join(ROOT, OUT!)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })

    const palDir = join(HOME, '.openpipal', 'agents', CUSTOM_PAL)
    mkdirSync(palDir, { recursive: true })
    writeFileSync(join(palDir, 'meta.json'), JSON.stringify({ id: CUSTOM_PAL, name: '对照用 Pal', icon: '🤖', description: '前后对照用的自建 Pal', createdAt: 1, updatedAt: 1 }), 'utf8')
    writeFileSync(join(palDir, 'agent.md'), '# 对照用 Pal\n\n你是一个帮人整理周报的 Pal。\n', 'utf8')

    const { initRoles } = await import('../../src/main/role-manager')
    const conv = await import('../../src/main/conversation-service')
    const { initSkills, preloadSkillEngine } = await import('../../src/main/skill-manager')
    const { initSubagents, preloadSubagentEngine } = await import('../../src/main/subagent-manager')
    const { resolveAgentOverrides } = await import('../../src/main/agent-overrides')
    const { createPiCoreAgentRuntime } = await import('../../src/main/agent-runtime/pi-core-runtime')
    initRoles()
    await conv.initializeConversationService({ newSessionStorage: 'pi-jsonl-v4' })
    // 和启动时同一个顺序：先 preload 再 init（index.ts initializeOptionalStartupCapability）
    await preloadSkillEngine()
    initSkills()
    await preloadSubagentEngine()
    initSubagents()

    const cases = [
      ...BUILTIN.map(role => ({ name: role, create: () => conv.createConversation(role, `对照 ${role}`) })),
      { name: 'custom-pal', create: () => conv.createConversation('general', '对照 自建 Pal', CUSTOM_PAL, CUSTOM_PAL) }
    ]
    let written = 0
    for (const c of cases) {
      for (const source of SOURCES) {
        const created = await c.create()
        const record = (await conv.getConversation(created.id))!
        // 各入口自己怎么取身份就怎么取（ipc-handlers chat:send / http-server / scheduler）
        const overrides = source === 'desktop'
          ? resolveAgentOverrides({ agentId: record.agentId, workspaceId: record.workspaceId, conversationConfig: record.config, conversationId: record.id })
          : resolveAgentOverrides({ workspaceId: record.workspaceId, conversationConfig: record.config, conversationId: record.id })
        const faux = fauxProvider()
        const models = createModels()
        models.setProvider(faux.provider)
        state.model = faux.getModel()
        state.models = models
        let captured: { systemPrompt?: string; tools?: Array<{ name: string; description: string; parameters: unknown }> } = {}
        faux.setResponses([(context: any) => {
          // Pi 1.x 把系统提示词和工具折进开头那条 system 消息（normalizeContext）
          captured = { systemPrompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages) as never }
          return fauxAssistantMessage('好')
        }])
        const runtime = createPiCoreAgentRuntime()
        for await (const _event of runtime.agentChat([{ role: 'user', content: '你好' } as never], undefined, source, overrides)) { /* 只要它把请求发出来 */ }
        expect(captured.systemPrompt, `${c.name} / ${source} 没发出请求`).toBeTruthy()
        const base = `${c.name}.${source}`
        writeFileSync(join(dir, `${base}.prompt.md`), normalize(captured.systemPrompt ?? ''), 'utf8')
        const tools = (captured.tools ?? []).map(t => ({ name: t.name, description: t.description, parameters: t.parameters }))
        writeFileSync(join(dir, `${base}.tools.json`), normalize(JSON.stringify(tools, null, 2)), 'utf8')
        written++
      }
    }
    expect(written).toBe(cases.length * SOURCES.length)
  }, 120_000)
})
