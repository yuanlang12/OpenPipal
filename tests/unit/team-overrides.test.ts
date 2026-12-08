/**
 * 团队（项目）对话的 overrides（设计稿 §4 / §5 / §6 / §11；所有者 2026-12-01：项目里没有成员和组长）：
 *   - 会话记录带 teamId → 一律以默认助手跑：系统提示 = 默认助手的提示词 + 项目层；会话记录和入口带来的 Pal 都不认
 *   - 主对话 / 任务 / 老话题各拿各的项目层；首轮快照，前缀稳定
 *   - overrides.teamId / 工作目录（团队的）跟着走；天花板 readonly 压给所有人
 *   - 团队目录没了 → 按普通会话跑（老记录里的 Pal 照旧认），不整条拒
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-overrides-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const DATA = join(HOME, '.openpipal')

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))
vi.mock('../../src/main/mcp-manager', () => ({ listMcpSkillDirs: () => [], getMcpToolIndex: () => '', hasVisibleMcpServer: () => false }))
vi.mock('../../src/main/conversation-service', () => ({
  peekConversation: (id: string) => convs.get(id) ?? null,
  listConversationsCached: () => Array.from(convs.values()).sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0)),
  updateConversationConfig: async () => true
}))
const convs = new Map<string, Record<string, unknown>>()

const pal = (id: string, name: string, frontmatter: string[] = [], memory?: string): void => {
  const dir = join(DATA, 'agents', id)
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, name, icon: '🤖', description: `${name}的介绍`, createdAt: 1, updatedAt: 1 }), 'utf8')
  writeFileSync(join(dir, 'agent.md'), [...(frontmatter.length ? ['---', ...frontmatter, '---', ''] : []), `# ${name}人设`, ''].join('\n'), 'utf8')
  if (memory) writeFileSync(join(dir, 'memory', 'note.md'), memory, 'utf8')
}
// 老团队的组长 / 成员：老会话记录里还带着它们的 id
const LEAD = 'pal-lead-0000-4000-8000-000000000001'
const CODER = 'pal-code-0000-4000-8000-000000000003'
pal(LEAD, '备课 Pal', [], '---\ndescription: 偏好\n---\n喜欢短句。\n')
pal(CODER, '会写码的', ['permission-tier: allowed'])

const store = await import('../../src/main/team-store')
const overridesMod = await import('../../src/main/agent-overrides')
const { GENERAL_SYSTEM_PROMPT } = await import('../../src/main/role-manager')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

const ROSTER_WORDS = ['### 成员', 'create_member', '`pal`', '组长', '验收员']

describe('团队（项目）对话的 overrides', () => {
  it('系统提示 = 默认助手 + 项目层；老记录和入口带来的 Pal 都不认（没有人设、没有它的记忆、没有 workspaceId）；teamId / 工作目录跟团队走', () => {
    const team = store.createTeam({ name: '教研组', charter: '教案按新课标写。' })
    convs.set('c-team', { id: 'c-team', role: 'general', workspaceId: LEAD, agent: LEAD, teamId: team.id })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-team', workspaceId: LEAD, agentId: LEAD })!
    expect(o.teamId).toBe(team.id)
    expect(o.channel).toBeUndefined()
    expect(o.workingDir).toBe(join(team.dir, 'shared'))
    expect(o.workspaceId).toBeUndefined()
    expect(o.agentId).toBe('general')
    expect(o.roleName).toBe('general')
    const prompt = o.systemPrompt
    expect(prompt.startsWith(GENERAL_SYSTEM_PROMPT)).toBe(true)
    expect(prompt).toContain('## 你所在的项目：教研组')
    expect(prompt).toContain('教案按新课标写。')
    expect(prompt).not.toContain('# 备课 Pal人设')
    expect(prompt).not.toContain('## 你的记忆')
    expect(prompt).not.toContain('喜欢短句')
    for (const word of ROSTER_WORDS) expect(prompt).not.toContain(word)
    expect(o.permissionTier).toBeUndefined()
  })

  it('改代码仓库的任务：在自己的仓库副本里干活，拿到代码那几句规矩；副本没了回任务文件夹；别的任务一个字不多', () => {
    const team = store.createTeam({ name: '仓库组', charter: '章程。' })
    const folder = join(team.dir, 'shared', 'fix-1234')
    const dir = join(folder, 'proj')
    mkdirSync(dir, { recursive: true })
    const repo = { root: join(HOME, 'proj'), dir, branch: 'task/abcd1234', base: 'a'.repeat(40) }
    const add = (id: string, teamThread: object): void => { convs.set(id, { id, title: id, role: 'general', teamId: team.id, config: { teamThread: { parent: 'm', folder, ...teamThread } }, updatedAt: 1 }) }
    add('c-repo', { repo }); add('c-plain', {}); add('c-gone', { repo: { ...repo, dir: join(folder, 'gone') } })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-repo' })!
    expect(o.workingDir).toBe(dir)
    expect(o.systemPrompt).toContain('分支 task/abcd1234')
    expect(o.systemPrompt).toContain(`你的仓库副本是 ${dir}`)
    const plain = overridesMod.resolveAgentOverrides({ conversationId: 'c-plain' })!
    expect(plain.workingDir).toBe(folder)
    expect(plain.systemPrompt).not.toContain('仓库副本')
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-gone' })!.workingDir).toBe(folder)
  })

  it('主对话拿协调那一层、任务拿做活那一层（老记录里的 light: true 当普通任务）、人直接开的老话题拿话题那一层', () => {
    const team = store.createTeam({ name: '三种组', charter: '章程。' })
    convs.set('c-main', { id: 'c-main', title: '三种组', role: 'general', teamId: team.id, config: { teamMain: true }, updatedAt: 4 })
    convs.set('c-task', { id: 'c-task', title: '做海报', role: 'general', teamId: team.id, config: { teamThread: { parent: 'c-main', folder: join(team.dir, 'shared', 'x-1234') } }, updatedAt: 3 })
    convs.set('c-light', { id: 'c-light', title: '写通知', role: 'general', teamId: team.id, config: { teamThread: { parent: 'c-main', light: true } }, updatedAt: 2 })
    convs.set('c-topic', { id: 'c-topic', title: '老话题', role: 'general', workspaceId: LEAD, agent: LEAD, teamId: team.id, updatedAt: 1 })
    const prompt = (id: string): string => overridesMod.resolveAgentOverrides({ conversationId: id })!.systemPrompt
    expect(prompt('c-main')).toContain('这里是项目的主对话')
    expect(prompt('c-task')).toContain('这条任务是在项目的主对话里开出来的')
    expect(prompt('c-task')).toContain('`profile` 填 `verifier`')
    // 2026-12-05 前开出来的「小活」：记录里还留着 light: true，现在不读，和普通任务拿同一层
    expect(prompt('c-light')).toContain('这条任务是在项目的主对话里开出来的')
    expect(prompt('c-light')).toContain('`profile` 填 `verifier`')
    expect(prompt('c-light')).not.toContain('小活')
    expect(prompt('c-topic')).toContain('这条话题是主人直接在项目里开的')
    for (const id of ['c-main', 'c-task', 'c-light', 'c-topic']) {
      for (const word of ROSTER_WORDS) expect(prompt(id)).not.toContain(word)
    }
  })

  it('提示词快照到这条对话的首轮：章程中途改了，这条对话的前缀不变；别的对话拿到新的', () => {
    const team = store.createTeam({ name: '快照组', charter: '旧章程。' })
    convs.set('c-snap', { id: 'c-snap', role: 'general', teamId: team.id, config: { teamMain: true } })
    const first = overridesMod.resolveAgentOverrides({ conversationId: 'c-snap' })!.systemPrompt
    store.updateTeamMd(team.id, { charter: '新章程。' })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-snap' })!.systemPrompt).toBe(first)
    convs.set('c-snap2', { id: 'c-snap2', role: 'general', teamId: team.id, config: { teamMain: true } })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-snap2' })!.systemPrompt).toContain('新章程。')
  })

  it('会话显式选了目录就以会话为准', () => {
    const team = store.createTeam({ name: '选目录' })
    convs.set('c-dir', { id: 'c-dir', role: 'general', teamId: team.id, config: { workingDir: '/tmp/picked' } })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-dir', conversationConfig: { workingDir: '/tmp/picked' } as never })!
    expect(o.workingDir).toBe('/tmp/picked')
  })

  it('频道：章程按团队 → 频道拼接；频道 team.md 里老的 lead 不认', () => {
    const team = store.createTeam({ name: '有频道', charter: '团队章程。' })
    const cdir = join(team.dir, 'channels', '出题')
    mkdirSync(cdir, { recursive: true })
    writeFileSync(join(cdir, 'team.md'), `---\nlead: ${LEAD}\n---\n\n频道章程。\n`, 'utf8')
    convs.set('c-chan', { id: 'c-chan', role: 'general', workspaceId: LEAD, agent: LEAD, teamId: team.id, channel: '出题' })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-chan' })!
    expect(o.workspaceId).toBeUndefined()
    expect(o.channel).toBe('出题')
    expect(o.systemPrompt).toContain('## 你所在的项目：有频道 › 出题')
    expect(o.systemPrompt).toContain('团队章程。')
    expect(o.systemPrompt).toContain('频道章程。')
    expect(o.systemPrompt).not.toContain('# 备课 Pal人设')
  })

  it('天花板：readonly 压给所有人；auto / full 不放宽——老记录里是会写码的 Pal 也一样按默认助手算，没有档位开关', () => {
    const ro = store.createTeam({ name: '只读', tier: 'readonly' })
    convs.set('c-ro', { id: 'c-ro', role: 'general', teamId: ro.id })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-ro' })!.permissionTier).toBe('readonly')

    const auto = store.createTeam({ name: '自动', tier: 'auto' })
    convs.set('c-auto', { id: 'c-auto', role: 'general', workspaceId: CODER, agent: CODER, teamId: auto.id })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-auto', workspaceId: CODER, conversationConfig: { permissionTier: 'full' } as never })!.permissionTier).toBeUndefined()

    const full = store.createTeam({ name: '全开', tier: 'full' })
    convs.set('c-full', { id: 'c-full', role: 'general', teamId: full.id })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-full', conversationConfig: { permissionTier: 'full' } as never })!.permissionTier).toBeUndefined()
  })

  it('老话题的项目层带频道最近话题索引：同团队同频道、不含当前话题；主对话不带；写记忆的规矩都在', () => {
    const team = store.createTeam({ name: '索引组' })
    convs.set('c-now', { id: 'c-now', title: '当前话题', role: 'general', teamId: team.id, updatedAt: 3 })
    convs.set('c-old', { id: 'c-old', title: '上周的教案', role: 'general', teamId: team.id, updatedAt: 2 })
    convs.set('c-chan2', { id: 'c-chan2', title: '批改频道的', role: 'general', teamId: team.id, channel: '批改', updatedAt: 1 })
    convs.set('c-other', { id: 'c-other', title: '别的团队的', role: 'general', teamId: 'team-else', updatedAt: 1 })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-now' })!
    expect(o.systemPrompt).toContain('### 频道最近话题')
    expect(o.systemPrompt).toContain('- 上周的教案（1970-01-01）产物：')
    expect(o.systemPrompt).toContain(join('outputs', 'c-old'))
    expect(o.systemPrompt).not.toContain('当前话题（')
    expect(o.systemPrompt).not.toContain('批改频道的')
    expect(o.systemPrompt).not.toContain('别的团队的')
    expect(o.systemPrompt).toContain('### 项目记忆怎么写')
    expect(o.systemPrompt).toContain(`${join(team.dir, 'memory')}/<一事一名>.md`)
    convs.set('c-main-idx', { id: 'c-main-idx', title: '索引组', role: 'general', teamId: team.id, config: { teamMain: true }, updatedAt: 0 })
    expect(overridesMod.resolveAgentOverrides({ conversationId: 'c-main-idx' })!.systemPrompt).not.toContain('### 频道最近话题')
  })

  it('团队目录没了：按普通会话跑，没有项目层（老记录里的 Pal 照旧认）', () => {
    convs.set('c-gone', { id: 'c-gone', role: 'general', workspaceId: LEAD, agent: LEAD, teamId: 'team-gone-0000' })
    const o = overridesMod.resolveAgentOverrides({ conversationId: 'c-gone', workspaceId: LEAD })!
    expect(o.teamId).toBeUndefined()
    expect(o.systemPrompt).not.toContain('你所在的项目')
    expect(o.systemPrompt).toContain('# 备课 Pal人设')
  })
})
