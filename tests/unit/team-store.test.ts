/**
 * 团队目录（设计稿 docs/claude/team-collaboration-design.md §3 / §2.1）：
 *   - team.md frontmatter 是声明，正文是章程；tier 缺省 auto。项目里没有成员和组长（所有者 2026-12-01）：
 *     新建的不写 lead / members，老团队写着的两行留在文件里、读的时候不认
 *   - 频道只收窄：tier 求交、章程与记忆索引按"团队 → 频道"拼接、工作目录优先频道的 shared/
 *   - 工具边界求交：禁用取并、MCP 白名单取交（交集为空 = 一个都不许）、工作目录用边界的
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-team-store-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const DATA = join(HOME, '.openpipal')
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => HOME } }))

const pal = (id: string, name: string, description = ''): void => {
  const dir = join(DATA, 'agents', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id, name, icon: '🤖', description, createdAt: 1, updatedAt: 1 }), 'utf8')
  writeFileSync(join(dir, 'agent.md'), `# ${name}\n`, 'utf8')
}
// 老团队名单里的 Pal：读团队时不认，但它们原样留着
const A = 'pal-a-000000-4000-8000-000000000001'
const B = 'pal-b-000000-4000-8000-000000000002'
pal(A, '备课 Pal', '写教案')
pal(B, '出题 Pal', '出练习题')

const store = await import('../../src/main/team-store')
afterAll(() => rmSync(HOME, { recursive: true, force: true }))

describe('团队目录', () => {
  it('创建：team.md 声明 + 章程；memory/ shared/ rules/ 就位；不写 lead / members', () => {
    const team = store.createTeam({ name: '教研组', charter: '教案按新课标写。' })
    expect(store.isTeamId(team.id)).toBe(true)
    expect(team).toMatchObject({ name: '教研组', tier: 'auto', charter: '教案按新课标写。', handoffBudget: store.DEFAULT_HANDOFF_BUDGET })
    expect(team).not.toHaveProperty('lead')
    expect(team).not.toHaveProperty('members')
    for (const sub of ['memory', 'shared', 'rules']) expect(existsSync(join(team.dir, sub))).toBe(true)
    const md = readFileSync(join(team.dir, 'team.md'), 'utf8')
    expect(md).not.toMatch(/^(lead|members):/m)
    const listed = store.listTeams().find(t => t.id === team.id)!
    expect(listed).not.toHaveProperty('lead')
    expect(listed).not.toHaveProperty('members')
  })

  it('创建校验：只要有名字', () => {
    expect(() => store.createTeam({ name: ' ' })).toThrow(/名字/)
  })

  it('读老团队：lead / members 两行不认（文件里照留），名单里的 Pal 原样在；tier 认不出当 auto、handoff-budget: off', () => {
    const id = 'team-manual-0000'
    const dir = join(DATA, 'teams', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'team.md'), ['---', 'name: 手写', `lead: ${A}`, `members: ${B}, ${A}`, 'tier: whatever', 'handoff-budget: off', '---', '', '章程正文', ''].join('\n'), 'utf8')
    const team = store.readTeam(id)!
    expect(team).not.toHaveProperty('lead')
    expect(team).not.toHaveProperty('members')
    expect(team.tier).toBe('auto')
    expect(team.handoffBudget).toBe('off')
    expect(team.charter).toBe('章程正文')
    const scope = store.resolveTeamScope(id)!
    expect(scope).not.toHaveProperty('lead')
    expect(scope).not.toHaveProperty('members')
    expect(store.getTeamDetail(id)).not.toHaveProperty('memberProfiles')
    // 改章程不动那两行（不删用户的数据）；名单里的 Pal 本身也还在
    store.updateTeamMd(id, { charter: '新章程' })
    const md = readFileSync(join(dir, 'team.md'), 'utf8')
    expect(md).toContain(`lead: ${A}`)
    expect(md).toContain(`members: ${B}, ${A}`)
    expect(existsSync(join(DATA, 'agents', A, 'meta.json'))).toBe(true)
    expect(store.readTeam('nope')).toBeNull()
    expect(store.isTeamId('../etc')).toBe(false)
  })

  it('话题生效层：不要求名单；工作目录 = shared/；记忆索引只在有 MEMORY.md 时出现', () => {
    const team = store.createTeam({ name: '带记忆' })
    const scope = store.resolveTeamScope(team.id)!
    expect(scope).toMatchObject({ teamId: team.id, name: '带记忆', tier: 'auto' })
    expect(scope.workingDir).toBe(join(team.dir, 'shared'))
    expect(scope.memoryIndexes).toEqual([])
    store.writeTeamMemory(scope, '家长沟通不提分数', '---\ndescription: 家长群里不说具体分数\ntype: convention\n---\n\n年级组定的。\n')
    const again = store.resolveTeamScope(team.id)!
    expect(again.memoryIndexes).toHaveLength(1)
    expect(again.memoryIndexes[0].index).toContain('[家长沟通不提分数](家长沟通不提分数.md) (convention) -- 家长群里不说具体分数')
    // 索引读的时候现算：Pal 用 write 直接放进去的文件（没人更新 MEMORY.md）下一轮就在索引里
    writeFileSync(join(team.dir, 'memory', '直接写的.md'), '---\ndescription: 用 write 放进来的\ntype: gotcha\n---\n\n正文\n', 'utf8')
    expect(store.resolveTeamScope(team.id)!.memoryIndexes[0].index).toContain('[直接写的](直接写的.md) (gotcha) -- 用 write 放进来的')
    expect(readFileSync(join(team.dir, 'memory', 'MEMORY.md'), 'utf8')).not.toContain('直接写的')
  })

  it('频道只收窄：tier 求交、章程按团队→频道拼接、频道有 shared/ 就用频道的；频道里老的名单不认', () => {
    const team = store.createTeam({ name: '教研组2', charter: '团队章程。' })
    const cdir = join(team.dir, 'channels', '批改')
    mkdirSync(join(cdir, 'memory'), { recursive: true })
    writeFileSync(join(cdir, 'team.md'), ['---', `members: ${A}`, `lead: ${A}`, 'tier: readonly', '---', '', '批改频道章程。', ''].join('\n'), 'utf8')
    writeFileSync(join(cdir, 'memory', 'x.md'), '---\ndescription: 频道记忆\n---\n\n正文\n', 'utf8')
    expect(store.listChannels(team.id)).toEqual(['批改'])
    const scope = store.resolveTeamScope(team.id, '批改')!
    expect(scope).not.toHaveProperty('members')
    expect(scope.tier).toBe('readonly')
    expect(scope.charters.map(c => c.body)).toEqual(['团队章程。', '批改频道章程。'])
    expect(scope.memoryIndexes.map(m => m.index)).toEqual(['- [x](x.md) -- 频道记忆'])
    expect(scope.memoryWriteDir).toBe(join(cdir, 'memory'))
    expect(scope.workingDir).toBe(join(team.dir, 'shared'))
    mkdirSync(join(cdir, 'shared'))
    expect(store.resolveTeamScope(team.id, '批改')!.workingDir).toBe(join(cdir, 'shared'))
    expect(store.resolveTeamScope(team.id, '不存在')).toBeNull()
    expect(store.resolveTeamScope(team.id, '../批改')).toBeNull()
  })

  it('目录一动就通知：建团队 / 改 team.md / 写记忆 / 删团队都喊一声 teamId（左栏与面板据此当场刷新）；同一段里连写合成一次', async () => {
    const tick = () => Promise.resolve()
    const heard: string[] = []
    const off = store.onTeamChanged(id => heard.push(id))
    const team = store.createTeam({ name: '通知组' })
    await tick()
    store.updateTeamMd(team.id, { charter: '章程' })
    await tick()
    // 整理引擎一次落几条记忆：只喊一声（订阅方每次都是整份重拉）
    store.writeTeamMemory(store.resolveTeamScope(team.id)!, '一条', '---\ndescription: x\n---\n\n正文\n')
    store.writeTeamMemory(store.resolveTeamScope(team.id)!, '两条', '---\ndescription: y\n---\n\n正文\n')
    await tick()
    await store.deleteTeam(team.id)
    await tick()
    expect(heard).toEqual([team.id, team.id, team.id, team.id])
    off()
    store.createTeam({ name: '不再听' })
    await tick()
    expect(heard).toHaveLength(4)
  })

  it('任务的模型与思考深度（thread-model / thread-effort）：读进团队和生效层；认不出的档位当没写；改 team.md 别的字段时原样保留', () => {
    expect(store.declarationsFromFrontmatter({ 'thread-model': ' preset_a ', 'thread-effort': 'HIGH' })).toMatchObject({ threadModel: 'preset_a', threadEffort: 'high' })
    expect(store.declarationsFromFrontmatter({ 'thread-effort': 'off' }).threadEffort).toBe('off')
    expect(store.declarationsFromFrontmatter({ 'thread-model': ' ', 'thread-effort': 'turbo' })).toEqual({})

    const team = store.createTeam({ name: '模型组', charter: '章程。' })
    expect(team.threadModel).toBeUndefined()
    expect(store.resolveTeamScope(team.id)!.threadEffort).toBeUndefined()
    store.writeTeamMd(team.id, team.teamMd.replace('tier: auto', 'tier: auto\nthread-model: preset_a\nthread-effort: medium'))
    expect(store.readTeam(team.id)).toMatchObject({ threadModel: 'preset_a', threadEffort: 'medium' })
    expect(store.resolveTeamScope(team.id)).toMatchObject({ threadModel: 'preset_a', threadEffort: 'medium' })

    // 改名、改章程都走 updateTeamMd：这两条不能丢
    store.updateTeamMd(team.id, { name: '模型组二' })
    store.updateTeamMd(team.id, { charter: '新章程。' })
    const after = store.readTeam(team.id)!
    expect(after).toMatchObject({ name: '模型组二', charter: '新章程。', threadModel: 'preset_a', threadEffort: 'medium' })
    expect(after.teamMd).toContain('thread-model: preset_a')
    expect(after.teamMd).toContain('thread-effort: medium')
  })

  it('频道不能放宽 tier', () => {
    const team = store.createTeam({ name: '只读组', tier: 'readonly' })
    const cdir = join(team.dir, 'channels', '宽')
    mkdirSync(cdir, { recursive: true })
    writeFileSync(join(cdir, 'team.md'), '---\ntier: full\n---\n', 'utf8')
    expect(store.resolveTeamScope(team.id, '宽')!.tier).toBe('readonly')
  })
})

describe('求交', () => {
  it('tier 取更窄的；认不出的当 auto', () => {
    expect(store.intersectTier('full', 'auto')).toBe('auto')
    expect(store.intersectTier('auto', 'readonly')).toBe('readonly')
    expect(store.intersectTier(undefined, 'full')).toBe('auto')
    expect(store.intersectTier('full', undefined)).toBe('auto')
  })

  it('工具边界：禁用取并、MCP 白名单取交、交集为空一个都不许、工作目录用边界的', () => {
    expect(store.intersectToolsConfig({ disabledTools: ['a'], mcpServers: ['x', 'y'], workingDir: '/me' }, { disabledTools: ['b'], mcpServers: ['y', 'z'], workingDir: '/team' }))
      .toEqual({ workingDir: '/team', mcpServers: ['y'], disabledTools: ['a', 'b'] })
    expect(store.intersectToolsConfig({ mcpServers: ['x'] }, { mcpServers: ['z'] }).mcpServers).toEqual([store.NO_MCP_SERVERS_SENTINEL])
    expect(store.intersectToolsConfig({ mcpServers: ['x'] }, undefined)).toEqual({ mcpServers: ['x'] })
    expect(store.intersectToolsConfig(undefined, { mcpServers: ['z'] })).toEqual({ mcpServers: ['z'] })
    expect(store.intersectToolsConfig({ workingDir: '/me' }, {})).toEqual({ workingDir: '/me' })
    expect(store.intersectToolsConfig(undefined, undefined)).toEqual({})
  })
})

describe('项目层提示词', () => {
  // 名单、成员、组长、交接给成员的那一套都不该再出现在任何一种对话里（所有者 2026-12-01）
  const NO_ROSTER = ['### 成员', 'create_member', 'add_member', '`pal`', '组长', '名单', '验收员', '交接给']

  it('三种对话都讲项目、不带名单；章程、工作目录、记忆的写法都在', () => {
    const team = store.createTeam({ name: '提示组', charter: '章程一行。' })
    const scope = store.resolveTeamScope(team.id)!
    for (const role of ['coordinator', 'owner', 'topic'] as const) {
      const layer = store.buildTeamPromptLayer(scope, role)
      expect(layer).toContain('## 你所在的项目：提示组')
      expect(layer).toContain('### 章程：提示组\n章程一行。')
      expect(layer).toContain(`项目共用 ${join(team.dir, 'shared')}`)
      expect(layer).toContain('### 项目记忆怎么写')
      for (const word of NO_ROSTER) expect(layer).not.toContain(word)
    }
  })

  it('主对话：每件事自己判在这里做还是开任务，给的是事实（后台、看不到主对话、能并行、上限几条）；有 subagent；合并归主对话', async () => {
    const { MAX_PARALLEL_THREADS } = await import('../../src/shared/team-thread')
    const team = store.createTeam({ name: '协调组', charter: '我们要交付周报。' })
    const layer = store.buildTeamPromptLayer(store.resolveTeamScope(team.id)!, 'coordinator')
    expect(layer).toContain('这里是项目的主对话：主人把所有事都发到这里，你对每件事的结果负责。')
    expect(layer).toContain('在这里直接做，或者用 `team_thread` 的 start 开成任务')
    expect(layer).toContain('看不到这条主对话（背景全靠 `brief`）')
    expect(layer).toContain(`最多 ${MAX_PARALLEL_THREADS} 条同时跑，多的排队`)
    expect(layer).toContain('一般在这里做最省')
    expect(layer).toContain('`brief` 要写全')
    expect(layer).toContain('同一件事也别在这里再做一遍')
    expect(layer).toContain('在这里改 = 直接改主人的工作区')
    expect(layer).toContain('普通的 `git merge`')
    expect(layer).toContain('不要用 `update-ref`、`branch -f`')
    expect(layer).toContain('项目自己的事（改名、改章程）')
    // 主对话自己做的活：交付的事实、验收帮手的事实和可选的完成标准都在
    expect(layer).toContain('`profile` 填 `verifier`')
    expect(layer).toContain('一件放一个子文件夹')
    expect(layer).toContain('那件活的子文件夹的 `ACCEPTANCE.md`')
    expect(layer).toContain('照平常一样处理')
    expect(layer).not.toContain('项目刚建好')
    // 旧的"只协调、别自己动手、填 light"都没了
    expect(layer).not.toContain('只协调')
    expect(layer).not.toContain('自己再动手做同一件事')
    expect(layer).not.toContain('light')
  })

  it('空项目（章程空）：主对话先聊清楚这个项目、落到 rename / set_charter；不再说"别在主对话里自己做"；不问"要哪些角色"', () => {
    const team = store.createTeam({ name: '新项目' })
    const scope = store.resolveTeamScope(team.id)!
    expect(store.isTeamBlank(scope)).toBe(true)
    const layer = store.buildTeamPromptLayer(scope, 'coordinator')
    expect(layer).toContain('项目刚建好，章程还是空的')
    expect(layer).toContain('起名字（rename）、写章程（set_charter）')
    expect(layer).not.toContain('别在这条主对话里自己把活做掉')
    expect(layer).not.toContain('角色')
    // 任务和老话题不讲"先聊清楚"
    expect(store.buildTeamPromptLayer(scope, 'owner')).not.toContain('项目刚建好')
    store.updateTeamMd(team.id, { charter: '我们要交付一本绘本。' })
    expect(store.isTeamBlank(store.resolveTeamScope(team.id)!)).toBe(false)
  })

  it('三种对话共用「做活的人」那几句：按原话定高度、说做完要有依据、怎么验由自己定（给验收帮手的事实）、复验写清、交付的事实、ACCEPTANCE.md 可选', () => {
    const team = store.createTeam({ name: '做活组', charter: '章程。' })
    const scope = store.resolveTeamScope(team.id)!
    const owner = store.buildTeamPromptLayer(scope, 'owner')
    const topic = store.buildTeamPromptLayer(scope, 'topic')
    const main = store.buildTeamPromptLayer(scope, 'coordinator')
    for (const layer of [owner, topic, main]) {
      expect(layer).toContain('按他的原话定高度，他说的每一点都要有着落')
      expect(layer).toContain('说"做完了"要有依据')
      expect(layer).not.toContain('会被打回')
      expect(layer).toContain('怎么验、验多重由你定')
      expect(layer).toContain('量过、对得上就够')
      expect(layer).toContain('`profile` 填 `verifier`')
      expect(layer).toContain('一轮最多请三次')
      expect(layer).toContain('「没有独立验收」')
      expect(layer).toContain('复验时在 `task` 里写清哪些已通过且没再动')
      expect(layer).toContain('每轮请帮手（`subagent`）的次数有上限')
      expect(layer).toContain('没有本地服务、不保证联网')
      expect(layer).toContain('技能清单里有对口的，动手前先读')
      expect(layer).toContain('可以把完成标准写进')
      expect(layer).toContain('「免验收」')
    }
    expect(owner).toContain('这条任务是在项目的主对话里开出来的')
    expect(owner).toContain('主人不在这条任务里')
    expect(owner).toContain('任务文件夹里这一轮的成品')
    expect(owner).toContain('任务文件夹的 `ACCEPTANCE.md`')
    expect(topic).toContain('这条话题是主人直接在项目里开的')
    expect(topic).toContain('主人只在两处参与')
    expect(topic).toContain('共享文件夹里这一轮的成品')
    expect(topic).toContain('共享文件夹的 `ACCEPTANCE.md`')
    expect(topic).toContain('项目自己的事（改名、改章程）用 `manage_team`')
    // 删掉的那套：必写标准和做法说明、照最简陋的三处打磨、至少看两三轮、小活
    for (const layer of [owner, topic, main]) {
      expect(layer).not.toContain('DESIGN.md')
      expect(layer).not.toContain('开工前先把"做到什么算完成"写成')
      expect(layer).not.toContain('定成了小活')
      expect(layer).not.toContain('验收通过不等于做好了')
    }
    // 改代码的任务：边界和前后清单还在，完成标准不强制
    const repo = store.buildTeamPromptLayer(scope, 'owner', { repo: { dir: '/x/repo', branch: 'task/abcd' } })
    expect(repo).toContain('交付物是分支 task/abcd 上的提交')
    expect(repo).toContain('比两份清单的差集')
    expect(repo).toContain('不为了让测试通过去改已有测试的期望值')
    expect(repo).toContain('没实际跑过的不写"已验证"')
    expect(repo).not.toContain('完成标准里要有')
  })

  it('防回潮：三种对话的项目层里不出现具体活的名字当分类依据、不出现固定步骤数', () => {
    const team = store.createTeam({ name: '钉子组', charter: '章程。' })
    const scope = store.resolveTeamScope(team.id)!
    // 2026-12-05 删掉的那套是照一道网页小游戏评测题攒的（design-philosophy.md「硬规则只为安全、边界、成本」的两个警报）
    const BANNED = ['游戏', '长文档', '通知', '流程表', '小活', '大活', '最简陋', '最显得简陋', '两三轮', '5–9', '5-9', '三处', '再打磨', '至少看过', '几百字', 'DESIGN.md', 'light']
    for (const role of ['coordinator', 'owner', 'topic'] as const) {
      for (const layer of [store.buildTeamPromptLayer(scope, role), store.buildTeamPromptLayer(scope, role, { repo: { dir: '/x/repo', branch: 'task/abcd' } })]) {
        for (const word of BANNED) expect(layer, `${role} 里出现了「${word}」`).not.toContain(word)
        // "网页"只能当事实里的例子出现，不能拿来分大小活
        expect(layer).not.toMatch(/网页[、/ ]+游戏|网页算|算大活/)
      }
    }
  })
})

describe('资料库：主人自己放进来的资料', () => {
  // 测试里的"废纸篓"：挪到旁边一个文件夹，记下挪了什么
  const TRASH = join(HOME, 'trash')
  mkdirSync(TRASH, { recursive: true })
  const trashed: string[] = []
  const trash = async (path: string): Promise<void> => { trashed.push(path); renameSync(path, join(TRASH, `${trashed.length}`)) }
  const never = async (): Promise<'skip'> => { throw new Error('不该问重名') }
  const SRC = join(HOME, 'src')
  mkdirSync(join(SRC, '往年教案', 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(SRC, '课标.pdf'), 'PDF-1')
  writeFileSync(join(SRC, '往年教案', '第一课.md'), '# 第一课\n')
  writeFileSync(join(SRC, '往年教案', '.DS_Store'), 'x')
  writeFileSync(join(SRC, '往年教案', 'node_modules', 'x', 'index.js'), 'x')
  symlinkSync(join(SRC, '课标.pdf'), join(SRC, '往年教案', '链接.pdf'))

  it('加文件和文件夹：复制进 library/（原件不动）；隐藏文件、node_modules、符号链接不收；列出来带大小和文件数；喊一声', async () => {
    const team = store.createTeam({ name: '资料组' })
    expect(store.listTeamLibrary(team.id)).toEqual([])
    expect(existsSync(join(team.dir, 'library'))).toBe(false)
    await Promise.resolve() // 建团队那一声先过去
    const heard: string[] = []
    const off = store.onTeamChanged(id => heard.push(id))
    const result = await store.addToTeamLibrary(team.id, [join(SRC, '课标.pdf'), join(SRC, '往年教案')], { onConflict: never, trash })
    await Promise.resolve()
    off()
    expect(result).toEqual({ added: ['课标.pdf', '往年教案'], skipped: [], failed: [] })
    expect(heard).toEqual([team.id])
    expect(readdirSync(join(team.dir, 'library', '往年教案'))).toEqual(['第一课.md'])
    expect(existsSync(join(SRC, '课标.pdf'))).toBe(true)
    expect(store.listTeamLibrary(team.id).map(({ name, dir, size, files }) => ({ name, dir, size, files }))).toEqual([
      { name: '往年教案', dir: true, size: 12, files: 1 },
      { name: '课标.pdf', dir: false, size: 5, files: 1 }
    ])
    // 不在 shared/ 里：不会被当成团队做出来的成果
    expect(store.listTeamOutputs(team.id)).toEqual([])
  })

  it('重名：替换（原来那份进废纸篓）/ 两份都留（照访达排到「x 2」）/ 跳过', async () => {
    const team = store.createTeam({ name: '重名组' })
    const file = join(SRC, '课标.pdf')
    await store.addToTeamLibrary(team.id, [file, join(SRC, '往年教案')], { onConflict: never, trash })
    const before = trashed.length
    const asked: string[] = []
    const answer = (choice: 'replace' | 'keep' | 'skip') => async (name: string) => { asked.push(name); return choice }

    expect(await store.addToTeamLibrary(team.id, [file], { onConflict: answer('skip'), trash })).toEqual({ added: [], skipped: ['课标.pdf'], failed: [] })
    expect(await store.addToTeamLibrary(team.id, [file, join(SRC, '往年教案')], { onConflict: answer('keep'), trash })).toMatchObject({ added: ['课标 2.pdf', '往年教案 2'] })
    expect(trashed.length).toBe(before)
    writeFileSync(file, 'PDF-12345')
    expect(await store.addToTeamLibrary(team.id, [file], { onConflict: answer('replace'), trash })).toMatchObject({ added: ['课标.pdf'] })
    writeFileSync(file, 'PDF-1')
    expect(trashed.slice(before)).toEqual([join(team.dir, 'library', '课标.pdf')])
    expect(readFileSync(join(team.dir, 'library', '课标.pdf'), 'utf8')).toBe('PDF-12345')
    expect(asked).toEqual(['课标.pdf', '课标.pdf', '往年教案', '课标.pdf'])
    expect(store.listTeamLibrary(team.id).map(item => item.name)).toEqual(['往年教案', '往年教案 2', '课标 2.pdf', '课标.pdf'])
  })

  it('放不进来的如实报：太大（一次的上限）、不存在、隐藏文件、资料库里的东西再拖回来；不认识的团队什么都不做', async () => {
    const team = store.createTeam({ name: '上限组' })
    const hooks = { onConflict: never, trash }
    expect(await store.addToTeamLibrary(team.id, [join(SRC, '往年教案'), join(SRC, '课标.pdf')], { ...hooks, limits: { files: 1, bytes: 1024 } }))
      .toEqual({ added: ['往年教案'], skipped: [], failed: [{ name: '课标.pdf', reason: 'too-big' }] })
    expect(await store.addToTeamLibrary(team.id, [join(SRC, '课标.pdf')], { ...hooks, limits: { files: 10, bytes: 4 } })).toMatchObject({ failed: [{ name: '课标.pdf', reason: 'too-big' }] })
    expect(await store.addToTeamLibrary(team.id, [join(SRC, '没有.txt'), join(SRC, '往年教案', '.DS_Store'), join(team.dir, 'library', '往年教案')], hooks)).toEqual({
      added: [], skipped: [],
      failed: [{ name: '没有.txt', reason: 'failed' }, { name: '.DS_Store', reason: 'unsupported' }, { name: '往年教案', reason: 'unsupported' }]
    })
    expect(await store.addToTeamLibrary('team-nope', [join(SRC, '课标.pdf')], hooks)).toEqual({ added: [], skipped: [], failed: [] })
    expect(store.listTeamLibrary('team-nope')).toEqual([])
  })

  it('拿掉：只认第一层的名字，进废纸篓；爬不出资料库', async () => {
    const team = store.createTeam({ name: '拿掉组' })
    await store.addToTeamLibrary(team.id, [join(SRC, '课标.pdf')], { onConflict: never, trash })
    const before = trashed.length
    for (const bad of ['', '..', '../team.md', '往年教案/第一课.md', '.DS_Store', '没有.pdf']) expect(await store.removeFromTeamLibrary(team.id, bad, trash)).toBe(false)
    expect(trashed.length).toBe(before)
    expect(await store.removeFromTeamLibrary(team.id, '课标.pdf', trash)).toBe(true)
    expect(trashed.slice(before)).toEqual([join(team.dir, 'library', '课标.pdf')])
    expect(store.listTeamLibrary(team.id)).toEqual([])
    expect(existsSync(join(team.dir, 'team.md'))).toBe(true)
  })

  it('提示词：资料库有东西才多一行（在哪、叫什么、只读），文件夹带 /；多了只点名前 30 项', async () => {
    const team = store.createTeam({ name: '提示资料组' })
    expect(store.resolveTeamScope(team.id)!.library).toBeUndefined()
    expect(store.buildTeamPromptLayer(store.resolveTeamScope(team.id)!, 'coordinator')).not.toContain('资料库')
    await store.addToTeamLibrary(team.id, [join(SRC, '课标.pdf'), join(SRC, '往年教案')], { onConflict: never, trash })
    const scope = store.resolveTeamScope(team.id)!
    expect(scope.library).toEqual({ dir: join(team.dir, 'library'), names: ['往年教案/', '课标.pdf'] })
    for (const role of ['coordinator', 'owner', 'topic'] as const) {
      expect(store.buildTeamPromptLayer(scope, role)).toContain(`主人放进资料库的参考资料在 ${join(team.dir, 'library')}/（只读）：往年教案/、课标.pdf。`)
    }
    for (let i = 0; i < 40; i++) writeFileSync(join(team.dir, 'library', `讲义-${String(i).padStart(2, '0')}.md`), 'x')
    const many = store.buildTeamPromptLayer(store.resolveTeamScope(team.id)!, 'owner')
    expect(many).toContain('讲义-28.md 等 42 项。')
    expect(many).not.toContain('讲义-29.md')
  })
})

describe('团队记忆：主人在设置里改和删', () => {
  const moved: string[] = []
  const trash = async (path: string): Promise<void> => { moved.push(path); rmSync(path) }

  it('改：原文整份写回、索引跟着变、喊一声；只认已有的条目（不新建、爬不出 memory/）', async () => {
    const team = store.createTeam({ name: '记忆组' })
    const dir = join(team.dir, 'memory')
    store.writeTeamMemory(store.resolveTeamScope(team.id)!, '排版约定', '---\ndescription: 标题用黑体\ntype: convention\n---\n\n正文\n')
    await Promise.resolve()
    const heard: string[] = []
    const off = store.onTeamChanged(id => heard.push(id))
    expect(store.saveTeamMemoryEntry(team.id, '排版约定', '---\ndescription: 标题用宋体\ntype: convention\n---\n\n改过的正文\n')).toBe(true)
    await Promise.resolve()
    expect(heard).toEqual([team.id])
    expect(readFileSync(join(dir, '排版约定.md'), 'utf8')).toContain('改过的正文')
    expect(readFileSync(join(dir, 'MEMORY.md'), 'utf8')).toContain('标题用宋体')
    expect(store.readTeam(team.id)!.memoryIndex).toContain('标题用宋体')
    for (const bad of ['没有这条', 'MEMORY', '../team', '']) expect(store.saveTeamMemoryEntry(team.id, bad, 'x')).toBe(false)
    expect(readFileSync(join(team.dir, 'team.md'), 'utf8')).toContain('name: 记忆组')
    expect(existsSync(join(dir, '没有这条.md'))).toBe(false)
    expect(heard).toEqual([team.id])
    off()
  })

  it('删：文件进废纸篓、索引里没有了、设置页读到的也没有了；不存在的条目不动', async () => {
    const team = store.createTeam({ name: '删记忆组' })
    const scope = store.resolveTeamScope(team.id)!
    store.writeTeamMemory(scope, '留着', '---\ndescription: 留着的\n---\n\n正文\n')
    store.writeTeamMemory(scope, '过时了', '---\ndescription: 过时的\n---\n\n正文\n')
    expect(await store.removeTeamMemoryEntry(team.id, '没有这条', trash)).toBe(false)
    expect(await store.removeTeamMemoryEntry(team.id, '过时了', trash)).toBe(true)
    expect(moved).toEqual([join(team.dir, 'memory', '过时了.md')])
    expect(store.getTeamDetail(team.id)!.memories.map(m => m.name)).toEqual(['留着'])
    const index = readFileSync(join(team.dir, 'memory', 'MEMORY.md'), 'utf8')
    expect(index).toContain('留着的')
    expect(index).not.toContain('过时的')
  })
})
