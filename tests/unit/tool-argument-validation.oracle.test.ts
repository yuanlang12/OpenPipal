/**
 * Pi 1.5 validates tool arguments with pi-schema instead of TypeBox (different coercion rules).
 * Oracle: every real OpenPipal tool schema — product tools, browser tools, the MCP gateway and
 * the execution tools — must accept, coerce and reject the same arguments as Pi 0.84.4 did.
 * The old pi-ai comes with the dev-only alias `pi-agent-core-0844`; without it the oracle skips.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { validateToolArguments } from '@earendil-works/pi-ai'

vi.mock('../../src/main/browser-control', () => ({ sendBrowserCommand: vi.fn(), isBrowserControlReady: () => true }))
vi.mock('../../src/main/mcp-manager', () => ({
  searchMcpTools: vi.fn(),
  callMcpTool: vi.fn(),
  callMcpToolStructured: vi.fn(),
  describeMcpTool: vi.fn(),
  isMcpTool: vi.fn(() => true),
  getMcpToolUi: vi.fn(),
  resolveMcpToolServerIdentity: vi.fn(),
  extractTextFromContentBlocks: vi.fn(() => ''),
  listMcpSkillDirs: () => [],
  getMcpTools: () => [{ name: 'notes__search', serverName: 'notes', description: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }]
}))

const oldAi = await import('../../node_modules/pi-agent-core-0844/node_modules/@earendil-works/pi-ai/dist/index.js')
  .catch(() => undefined) as { validateToolArguments: typeof validateToolArguments } | undefined

const { createBrowserControlTools } = await import('../../src/main/browser-tools')
const { buildOpenPipalProductTools, AskUserResolver } = await import('../../src/main/openpipal-product-tools')
const { buildMcpBridgeTools } = await import('../../src/main/pi-mcp-bridge')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-arg-validation-'))
const execution = buildPiCoreExecutionTools(cwd)
type AnyTool = { name: string; parameters: { properties?: Record<string, any>; required?: string[] } }
const tools = [
  ...buildOpenPipalProductTools('desktop', new AskUserResolver(), { workingDir: cwd, roleName: 'design' } as never),
  ...createBrowserControlTools(),
  ...buildMcpBridgeTools(undefined, 'arg-validation'),
  ...execution.tools
] as unknown as AnyTool[]

afterAll(async () => {
  await execution.dispose()
  fs.rmSync(cwd, { recursive: true, force: true })
})

function outcome(validate: typeof validateToolArguments, tool: AnyTool, args: unknown): string {
  try {
    return JSON.stringify(validate(tool as never, { type: 'toolCall', id: 'call', name: tool.name, arguments: structuredClone(args) as never }))
  } catch {
    return 'rejected'
  }
}

function sample(schema: any): unknown {
  if (schema.type === 'number' || schema.type === 'integer') return 1
  if (schema.type === 'boolean') return true
  if (schema.type === 'array') return []
  if (schema.type === 'object') return {}
  return schema.enum?.[0] ?? schema.const ?? schema.anyOf?.[0]?.const ?? 'x'
}

/** Per tool: the minimal valid call, then one property at a time in the shapes models get wrong. */
function cases(tool: AnyTool): Array<[string, unknown]> {
  const properties = tool.parameters.properties ?? {}
  const required = new Set(tool.parameters.required ?? [])
  const base = Object.fromEntries(Object.entries(properties).filter(([key]) => required.has(key)).map(([key, schema]) => [key, sample(schema)]))
  const result: Array<[string, unknown]> = [['minimal', base], ['unknown property', { ...base, unexpected: 1 }]]
  for (const [key, schema] of Object.entries(properties)) {
    if (schema.type === 'number' || schema.type === 'integer') {
      result.push([`${key} as numeric string`, { ...base, [key]: '5' }], [`${key} as non-numeric string`, { ...base, [key]: 'abc' }])
    }
    if (schema.type === 'boolean') result.push([`${key} as "true"`, { ...base, [key]: 'true' }])
    if (schema.type === 'string' && required.has(key)) result.push([`${key} as number`, { ...base, [key]: 42 }])
    if (!required.has(key)) result.push([`${key} as null`, { ...base, [key]: null }])
  }
  return result
}

describe('tool argument validation on OpenPipal\'s real schemas', () => {
  it('covers the whole surface', () => {
    const names = tools.map((tool) => tool.name)
    for (const name of ['create_artifact', 'questions_v2', 'manage_task', 'browser_click', 'mcp_execute', 'read', 'bash', 'edit', 'grep']) {
      expect(names).toContain(name)
    }
  })

  it('an optional number sent as a string is coerced; a non-number is rejected', () => {
    const read = tools.find((tool) => tool.name === 'read')!
    expect(outcome(validateToolArguments, read, { path: 'a.txt', offset: '5' })).toBe('{"path":"a.txt","offset":5}')
    expect(outcome(validateToolArguments, read, { path: 'a.txt', offset: 'soon' })).toBe('rejected')
  })

  it.skipIf(!oldAi)('accepts, coerces and rejects exactly as Pi 0.84.4 did (oracle)', () => {
    const differences: string[] = []
    let checked = 0
    for (const tool of tools) {
      for (const [label, args] of cases(tool)) {
        checked += 1
        const before = outcome(oldAi!.validateToolArguments, tool, args)
        const after = outcome(validateToolArguments, tool, args)
        if (before !== after) differences.push(`${tool.name} — ${label}: 0.84.4 ${before} / 1.5 ${after}`)
      }
    }
    expect(checked).toBeGreaterThan(200)
    expect(differences).toEqual([])
  })
})
