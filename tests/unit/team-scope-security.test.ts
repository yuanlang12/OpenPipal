/**
 * 团队租户边界（设计稿 §5）：本团队的 teams/<id>/ 可读；写只许 memory/ 与 shared/（含频道的）；
 * 别的团队、没在团队话题里的会话一律不可见；成员之间 agents/<别人>/ 仍不可读（Pal 的记忆是私事）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { assessToolScopeWithRoots, setConversationTeamResolver } from '../../src/main/pi-security'

const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-team-scope-'))
afterAll(() => fs.rmSync(fakeHome, { recursive: true, force: true }))
const root = path.join(fakeHome, '.openpipal')
const teams = path.join(root, 'teams')
const own = path.join(teams, 'team-own')
const other = path.join(teams, 'team-other')
for (const d of [path.join(own, 'memory'), path.join(own, 'shared'), path.join(own, 'rules'), path.join(own, 'channels', 'c1', 'memory'), path.join(own, 'channels', 'c1', 'shared'), path.join(other, 'shared'), path.join(root, 'agents', 'lead'), path.join(root, 'agents', 'member')]) {
  fs.mkdirSync(d, { recursive: true })
}
fs.writeFileSync(path.join(own, 'team.md'), '---\nname: own\n---\n', 'utf8')
const workingDir = path.join(own, 'shared')
const roots = {
  root,
  agents: path.join(root, 'agents'),
  conversations: path.join(root, 'conversations'),
  artifacts: path.join(root, 'conversations', 'artifacts'),
  outputs: path.join(root, 'outputs'),
  teams
}
const inTeam = { conversationId: 'conv-1', workspaceId: 'lead', teamId: 'team-own', workingDir }
const noTeam = { conversationId: 'conv-2', workspaceId: 'lead', workingDir }
const assess = (tool: string, args: Record<string, unknown>, scope = inTeam) => assessToolScopeWithRoots(tool, args, scope, roots)

// shell 命令里的路径是按"~/.openpipal/…"这个形状抓的（不是按 roots 抓），所以 bash 的用例用真实 home 的根来判
const home = os.homedir()
const homeRoot = path.join(home, '.openpipal')
const homeRoots = {
  root: homeRoot,
  agents: path.join(homeRoot, 'agents'),
  conversations: path.join(homeRoot, 'conversations'),
  artifacts: path.join(homeRoot, 'conversations', 'artifacts'),
  outputs: path.join(homeRoot, 'outputs'),
  teams: path.join(homeRoot, 'teams')
}
const ownHome = '~/.openpipal/teams/team-own'
const assessShell = (command: string, scope: Record<string, unknown> = { ...inTeam, workingDir: path.join(homeRoots.teams, 'team-own', 'shared') }) =>
  assessToolScopeWithRoots('bash', { command }, scope, homeRoots)

describe('团队目录的租户边界', () => {
  it('本团队目录可读：章程、记忆、共享文件夹、频道', () => {
    expect(assess('read', { path: path.join(own, 'team.md') })).toBeNull()
    expect(assess('read', { path: path.join(own, 'memory', 'x.md') })).toBeNull()
    expect(assess('ls', { path: path.join(own, 'shared') })).toBeNull()
    expect(assess('read', { path: path.join(own, 'channels', 'c1', 'team.md') })).toBeNull()
    expect(assessShell(`cat ${ownHome}/team.md`)).toBeNull()
  })

  it('主人放进资料库的东西（library/）：项目里的对话能读、不能写', () => {
    expect(assess('read', { path: path.join(own, 'library', '课标.pdf') })).toBeNull()
    expect(assess('ls', { path: path.join(own, 'library') })).toBeNull()
    expect(assess('write', { path: path.join(own, 'library', '课标.pdf'), content: 'x' })?.reason).toContain('只能写项目的 memory/ 与 shared/')
    expect(assessShell(`cat ${ownHome}/library/a.md`)).toBeNull()
    expect(assessShell(`rm ${ownHome}/library/a.md`)?.level).toBe('risky')
  })

  it('别的团队一律不可见；不在团队话题里的会话看不到任何团队目录', () => {
    expect(assess('read', { path: path.join(other, 'shared', 'a.md') })?.reason).toContain('其他项目')
    expect(assessShell('ls ~/.openpipal/teams/team-other')?.level).toBe('risky')
    expect(assess('read', { path: path.join(own, 'team.md') }, noTeam)?.reason).toContain('只有项目里的对话')
    expect(assessShell(`find ~/.openpipal/teams -name '*.md'`, noTeam)?.level).toBe('risky')
  })

  it('写只许 memory/ 与 shared/（含频道的）；章程 / 规则 / 工具边界只有人能改', () => {
    expect(assess('write', { path: path.join(own, 'memory', 'new.md'), content: 'x' })).toBeNull()
    expect(assess('write', { path: path.join(own, 'shared', '教案.md'), content: 'x' })).toBeNull()
    expect(assess('edit', { path: path.join(own, 'channels', 'c1', 'memory', 'y.md') })).toBeNull()
    expect(assess('write', { path: path.join(own, 'channels', 'c1', 'shared', 'z.md') })).toBeNull()
    expect(assess('write', { path: path.join(own, 'team.md'), content: 'x' })?.reason).toContain('只有人在 App 里能改')
    expect(assess('edit', { path: path.join(own, 'rules', 'r.ts') })?.level).toBe('risky')
    expect(assess('write', { path: path.join(own, 'tools', 'config.json') })?.level).toBe('risky')
    expect(assess('write', { path: path.join(own, 'channels', 'c1', 'team.md') })?.level).toBe('risky')
  })

  it('shell 里带写意图的命令同样按写边界判；只读命令不受影响', () => {
    expect(assessShell(`echo hi > ${ownHome}/team.md`)?.reason).toContain('只有人在 App 里能改')
    expect(assessShell(`sed -i '' 's/a/b/' ${ownHome}/rules/r.ts`)?.level).toBe('risky')
    expect(assessShell(`rm ${ownHome}/tools/config.json`)?.level).toBe('risky')
    expect(assessShell(`echo hi > ${ownHome}/shared/out.md`)).toBeNull()
    expect(assessShell(`tee ${ownHome}/memory/m.md`)).toBeNull()
    expect(assessShell(`grep -r 新课标 ${ownHome}/memory`)).toBeNull()
  })

  it('同团队别的话题的产物目录可读；别的团队的、没登记的仍然拦', () => {
    const outputs = roots.outputs
    for (const cid of ['conv-1', 'conv-mate', 'conv-foreign']) fs.mkdirSync(path.join(outputs, cid), { recursive: true })
    setConversationTeamResolver(id => ({ 'conv-mate': 'team-own', 'conv-foreign': 'team-other' } as Record<string, string>)[id])
    try {
      expect(assess('ls', { path: path.join(outputs, 'conv-1') })).toBeNull()
      expect(assess('ls', { path: path.join(outputs, 'conv-mate') })).toBeNull()
      expect(assess('ls', { path: path.join(outputs, 'conv-foreign') })?.level).toBe('risky')
      expect(assess('ls', { path: path.join(outputs, 'conv-unknown') })?.level).toBe('risky')
      expect(assess('ls', { path: path.join(outputs, 'conv-mate') }, noTeam)?.level).toBe('risky')
    } finally {
      setConversationTeamResolver(null)
    }
    expect(assess('ls', { path: path.join(outputs, 'conv-mate') })?.level).toBe('risky')
  })

  it('项目对话（2026-12-01 起不带 Pal，以默认助手跑）：本项目照样能读、只能写 memory/ 与 shared/，agents/ 下谁的都读不了', () => {
    const project = { conversationId: 'conv-1', teamId: 'team-own', workingDir }
    expect(assess('read', { path: path.join(own, 'team.md') }, project)).toBeNull()
    expect(assess('write', { path: path.join(own, 'shared', 'x', 'index.html'), content: 'x' }, project)).toBeNull()
    expect(assess('write', { path: path.join(own, 'memory', 'm.md'), content: 'x' }, project)).toBeNull()
    expect(assess('write', { path: path.join(own, 'team.md'), content: 'x' }, project)?.reason).toContain('只有人在 App 里能改')
    expect(assess('read', { path: path.join(other, 'shared', 'a.md') }, project)?.reason).toContain('其他项目')
    for (const pal of ['lead', 'member']) {
      expect(assess('read', { path: path.join(root, 'agents', pal, 'memory', 'x.md') }, project)?.reason).toContain('其他 Agent')
    }
  })

  it('团队不是安全边界：成员之间的 agents/<别人>/ 仍然不可读', () => {
    expect(assess('read', { path: path.join(root, 'agents', 'member', 'memory', 'private.md') })?.reason).toContain('其他 Agent')
    expect(assess('read', { path: path.join(root, 'agents', 'lead', 'memory', 'mine.md') })).toBeNull()
  })
})

// 成员的工作目录就在 teams/<id>/shared 里：bash 里写相对路径一个字都不用带数据目录名就能爬出去。
// 这些用例用隔离 home 的根判（相对路径按 scope.workingDir 算，不靠 home 的形状）
describe('bash 里的相对路径同样过租户边界', () => {
  const member = { conversationId: 'conv-1', workspaceId: 'member', teamId: 'team-own', workingDir }
  const sh = (command: string, scope: Record<string, unknown> = member) => assessToolScopeWithRoots('bash', { command }, scope, roots)

  it('读别的 Pal 的记忆：../ 爬出去、先 cd 再读，都拦；拒绝理由写出算出来的位置', () => {
    const denied = sh('cat ../../../agents/lead/memory/x.md')
    expect(denied?.level).toBe('risky')
    expect(denied?.reason).toContain('其他 Agent')
    expect(denied?.reason).toContain(path.join(root, 'agents', 'lead', 'memory', 'x.md'))
    expect(sh('cd ../../.. && cat agents/lead/memory/x.md')?.reason).toContain('其他 Agent')
    expect(sh('cd ../../../agents && cat lead/memory/x.md')?.reason).toContain('其他 Agent')
    expect(sh('head -n 5 "../../../agents/lead/memory/x.md"')?.level).toBe('risky')
  })

  it('列 ../.. 看到的是所有团队；再往上是整个数据目录——都拦', () => {
    expect(sh('ls ../..')?.reason).toContain('其他项目')
    expect(sh('ls -la ../../..')?.reason).toContain('禁止枚举整个 OpenPipal 数据目录')
    expect(sh('cd ../../.. && grep -r 密码')?.reason).toContain('禁止枚举整个 OpenPipal 数据目录')
  })

  it('读别的团队的共享文件夹：直接写相对路径、cd 进去再读，都拦', () => {
    expect(sh('cat ../../team-other/shared/x.md')?.reason).toContain('其他项目')
    expect(sh('cd ../../team-other/shared && cat x.md')?.reason).toContain('其他项目')
  })

  it('写边界同样按相对路径算：写章程拦，写 memory/ 与 shared/ 放过', () => {
    expect(sh('echo hi > ../team.md')?.reason).toContain('只有人在 App 里能改')
    expect(sh('cp notes.md ../rules/r.ts')?.level).toBe('risky')
    expect(sh('echo hi > ../memory/m.md')).toBeNull()
    expect(sh('rm -f ../memory/old.md')).toBeNull()
  })

  it('自己团队目录里的相对路径照常放过（含只把章程读出来、写进共享文件夹）', () => {
    for (const command of [
      'cat ./notes.md', 'ls .', 'ls ../shared', 'cat ../memory/x.md', 'grep -r 新课标 ../memory',
      'cat ../team.md > 摘要.md', 'cd .. && ls memory', 'cat ../../../agents/member/memory/mine.md'
    ]) expect(sh(command), command).toBeNull()
  })

  it('落在数据目录外的相对路径一律不管：普通项目命令不受影响', () => {
    const project = path.join(fakeHome, 'projects', 'app')
    fs.mkdirSync(project, { recursive: true })
    const outside = { conversationId: 'conv-2', workspaceId: 'lead', workingDir: project }
    for (const command of [
      'cd ../src && npm test', 'cat ../../notes.txt', 'ls ../..', 'echo x > ../out.txt', 'rm -f ./dist/a.js', 'grep -r TODO ../lib'
    ]) expect(sh(command, outside), command).toBeNull()
  })
})
