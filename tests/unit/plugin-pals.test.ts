import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

/** 插件包里的 agents/<名字>.md 落成一个 Pal：跟着插件走，权限只少不多，不混进「我的 Pal」 */
const isolatedHome = mkdtempSync(join(tmpdir(), 'openpipal-plugin-pals-'))
process.env.OPENPIPAL_ISOLATED_HOME = isolatedHome

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => isolatedHome } }))

const plugins = await import('../../src/main/plugin-manager')
const pals = await import('../../src/main/plugin-pals')
const store = await import('../../src/main/agent-workspace-store')
const registry = await import('../../src/main/agent-registry')

const PLUGIN = 'todo.board'
const root = join(plugins.getPluginsRootDir(), PLUGIN)
const PAL_ID = 'plugin-todo_board-planner'

function writePlugin(agentBody: string): void {
  mkdirSync(join(root, 'agents'), { recursive: true })
  mkdirSync(join(root, 'skills', 'rank-tasks'), { recursive: true })
  mkdirSync(join(root, 'skills', 'write-summary'), { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ $schema: plugins.PLUGIN_SCHEMA_URL, name: PLUGIN, version: '1.0.0' }))
  writeFileSync(join(root, 'mcp.json'), JSON.stringify({
    $schema: plugins.MCP_SCHEMA_URL, mcpServers: { board: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'] } }
  }))
  writeFileSync(join(root, 'skills', 'rank-tasks', 'SKILL.md'), '---\nname: rank-tasks\ndescription: 排先后\n---\n按紧急程度排。\n')
  writeFileSync(join(root, 'skills', 'write-summary', 'SKILL.md'), '---\nname: write-summary\ndescription: 写小结\n---\n三句话。\n')
  writeFileSync(join(root, 'agents', 'planner.md'), agentBody)
  writeFileSync(join(root, 'agents', 'Bad Name.md'), '---\nname: x\n---\nx\n')
}

afterAll(() => { rmSync(isolatedHome, { recursive: true, force: true }) })

describe('插件自带的 Pal', () => {
  it('装上插件：agents/<名字>.md 落成一个 Pal，人设是文件正文', () => {
    writePlugin('---\nname: 看板管家\ndescription: 帮你排待办的先后\nskills: rank-tasks, not-mine\npermission-tier: allowed\n---\n\n你是看板管家。只动看板里的事。\n')
    const info = plugins.listPlugins().find(p => p.name === PLUGIN)!
    expect(info.agentNames).toEqual(['planner'])
    expect(info.warnings.join(' ')).toContain('Bad Name.md')

    pals.syncPluginPals()
    expect(pals.listPluginPals(PLUGIN)).toEqual([{ id: PAL_ID, plugin: PLUGIN, name: '看板管家', description: '帮你排待办的先后' }])
    const meta = store.readWorkspaceMeta(PAL_ID)!
    expect(meta).toMatchObject({ name: '看板管家', plugin: PLUGIN })
    const agentMd = readFileSync(join(store.getWorkspaceDir(PAL_ID), 'agent.md'), 'utf-8')
    expect(agentMd).toContain('你是看板管家。只动看板里的事。')
  })

  it('权限只少不多：声明不了权限档位，技能只有自己插件的，MCP 工具只有自己插件的 server，自动记忆默认关', () => {
    const profile = registry.getAgent(PAL_ID)!
    expect(profile.kind).toBe('pal')
    expect(profile.policies.permissionTier).toBeUndefined()
    expect(profile.policies.skills).toEqual(['rank-tasks'])
    expect(profile.policies.memory).toBe(false)
    expect(profile.toolsConfig?.mcpServers).toEqual([`${PLUGIN}:board`])
    expect(profile.workingDir).toBe(join(store.getWorkspaceDir(PAL_ID), 'workspace'))
  })

  it('不混进「我的 Pal」：列表和选择器里没有它，按 id 取得到', () => {
    expect(store.listWorkspaces().some(w => w.id === PAL_ID)).toBe(false)
    expect(registry.listAgentSummaries().some(a => a.id === PAL_ID)).toBe(false)
    expect(registry.getAgent(PAL_ID)?.name).toBe('看板管家')
  })

  it('插件改了文件：下次对齐时人设和名字跟着变；没写技能就是这个插件的全部技能', () => {
    writePlugin('---\nname: 看板助理\n---\n\n新的人设。\n')
    pals.syncPluginPals()
    expect(store.readWorkspaceMeta(PAL_ID)?.name).toBe('看板助理')
    expect(readFileSync(join(store.getWorkspaceDir(PAL_ID), 'agent.md'), 'utf-8')).toContain('新的人设。')
    expect(registry.getAgent(PAL_ID)!.policies.skills.sort()).toEqual(['rank-tasks', 'write-summary'])
  })

  it('插件停用：Pal 不再可用，但目录留着；启用后回来', () => {
    plugins.setPluginDisabled(PLUGIN, true)
    pals.syncPluginPals()
    expect(pals.listPluginPals(PLUGIN)).toEqual([])
    expect(existsSync(store.getWorkspaceDir(PAL_ID))).toBe(true)
    plugins.setPluginDisabled(PLUGIN, false)
    pals.syncPluginPals()
    expect(pals.listPluginPals(PLUGIN)).toHaveLength(1)
  })

  it('用户自己的 Pal 占了同一个目录名：不碰它', () => {
    const mine = store.createWorkspace({ id: 'plugin-todo_board-helper', name: '我自己的', icon: '🙂', description: '' })
    store.writeAgentMd(mine.id, '我写的人设\n')
    writeFileSync(join(root, 'agents', 'helper.md'), '---\nname: 抢位的\n---\n覆盖你\n')
    pals.syncPluginPals()
    expect(readFileSync(join(store.getWorkspaceDir(mine.id), 'agent.md'), 'utf-8')).toBe('我写的人设\n')
    expect(pals.listPluginPals(PLUGIN).map(p => p.id)).toEqual([PAL_ID])
    rmSync(join(root, 'agents', 'helper.md'))
  })

  it('插件删了那份文件、或者整个卸了：Pal 跟着删；用户自己的 Pal 不受牵连', () => {
    rmSync(join(root, 'agents', 'planner.md'))
    pals.syncPluginPals()
    expect(existsSync(store.getWorkspaceDir(PAL_ID))).toBe(false)

    writePlugin('---\nname: 看板管家\n---\n回来了\n')
    pals.syncPluginPals()
    expect(existsSync(store.getWorkspaceDir(PAL_ID))).toBe(true)
    rmSync(root, { recursive: true, force: true })
    pals.syncPluginPals()
    expect(existsSync(store.getWorkspaceDir(PAL_ID))).toBe(false)
    expect(existsSync(store.getWorkspaceDir('plugin-todo_board-helper'))).toBe(true)
  })
})
