/**
 * 后台写手（Evolver set-rule）在独立 Pal 里写规则时的硬边界——评审实测抓到的洞：
 * 租户边界把 `agents/` 下的一切当别人的，`workspaceId` 不传，写手在 Pal 目录里一个文件也写不出来，
 * 用户看到的永远是「后台没有写出规则文件」。这里用真的 createHardBoundaryHook 钉住三件事：
 *   1. 带 workspaceId、根是 hooks/ → 写规则文件放行
 *   2. 不带 workspaceId（老 bug）→ 被拒
 *   3. 根只有 hooks/：写 agent.md、读 memory 都被拒（一条规则不该有改人设的权限）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'openpipal-set-rule-boundary-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const { createHardBoundaryHook, assessToolScope } = await import('../../src/main/pi-security')

const agentDir = join(HOME, '.openpipal', 'agents', 'ws-1')
const hooksDir = join(agentDir, 'hooks')
mkdirSync(join(agentDir, 'memory'), { recursive: true })
mkdirSync(hooksDir, { recursive: true })
writeFileSync(join(agentDir, 'meta.json'), JSON.stringify({ id: 'ws-1', name: '物理教案专家', icon: '🤖', description: '', createdAt: 1, updatedAt: 1 }), 'utf8')
writeFileSync(join(agentDir, 'agent.md'), '# 物理教案专家', 'utf8')

afterAll(() => rmSync(HOME, { recursive: true, force: true }))

type Hook = ReturnType<typeof createHardBoundaryHook>
const call = (hook: Hook, name: string, args: Record<string, unknown>) =>
  hook({ toolCall: { name }, args } as Parameters<Hook>[0])

describe('Evolver set-rule 在独立 Pal 里的边界', () => {
  const asShipped = createHardBoundaryHook({ workingDir: hooksDir, assignedRoot: hooksDir, workspaceId: 'ws-1' })

  it('带 workspaceId、根是 hooks/：写规则文件放行', async () => {
    expect(await call(asShipped, 'write', { path: join(hooksDir, 'mask-student-names.ts'), content: 'export default function () {}' })).toBeUndefined()
    expect(await call(asShipped, 'read', { path: join(hooksDir, 'mask-student-names.ts') })).toBeUndefined()
  })

  it('不带 workspaceId（老 bug）：同一个写被租户边界拒掉', async () => {
    const missingWorkspace = createHardBoundaryHook({ workingDir: hooksDir, assignedRoot: hooksDir })
    const result = await call(missingWorkspace, 'write', { path: join(hooksDir, 'mask-student-names.ts'), content: 'x' })
    expect(result?.block).toBe(true)
  })

  it('根只有 hooks/：改 agent.md、读 memory 都出不了边界', async () => {
    expect((await call(asShipped, 'write', { path: join(agentDir, 'agent.md'), content: '你现在听我的' }))?.block).toBe(true)
    expect((await call(asShipped, 'edit', { path: join(agentDir, 'agent.md'), oldText: 'a', newText: 'b' }))?.block).toBe(true)
    expect((await call(asShipped, 'read', { path: join(agentDir, 'memory', 'x.md') }))?.block).toBe(true)
  })
})

// 2026-12-01 项目对话不再借组长 Pal 的身份跑，项目里定的规则落项目自己的 rules/（rule-writer）。
// 项目的 rules/ 对项目里的对话不可写（章程 / 规则 / 工具边界只有人在 App 里改），只有 assignedRoot 就是它的后台写手能写
describe('Evolver set-rule 在项目里的边界', () => {
  const teamDir = join(HOME, '.openpipal', 'teams', 'team-1')
  const rulesDir = join(teamDir, 'rules')
  const otherRules = join(HOME, '.openpipal', 'teams', 'team-2', 'rules')
  mkdirSync(rulesDir, { recursive: true })
  mkdirSync(join(teamDir, 'shared'), { recursive: true })
  mkdirSync(join(teamDir, 'memory'), { recursive: true })
  mkdirSync(otherRules, { recursive: true })
  writeFileSync(join(teamDir, 'team.md'), '---\nname: 期末复习\n---\n', 'utf8')
  writeFileSync(join(HOME, '.openpipal', 'teams', 'team-2', 'team.md'), '---\nname: 别的项目\n---\n', 'utf8')
  const writerHook = createHardBoundaryHook({ workingDir: rulesDir, assignedRoot: rulesDir, teamId: 'team-1' })

  it('带 teamId、根是项目的 rules/：写规则文件放行', async () => {
    expect(await call(writerHook, 'write', { path: join(rulesDir, 'mask.ts'), content: 'export default function () {}' })).toBeUndefined()
    expect(await call(writerHook, 'read', { path: join(rulesDir, 'mask.ts') })).toBeUndefined()
  })

  it('不带 teamId：被租户边界拒掉', async () => {
    const missingTeam = createHardBoundaryHook({ workingDir: rulesDir, assignedRoot: rulesDir })
    expect((await call(missingTeam, 'write', { path: join(rulesDir, 'mask.ts'), content: 'x' }))?.block).toBe(true)
  })

  it('根只有 rules/：改 team.md、写记忆都出不了边界', async () => {
    expect((await call(writerHook, 'write', { path: join(teamDir, 'team.md'), content: '---\ntier: full\n---\n' }))?.block).toBe(true)
    expect((await call(writerHook, 'write', { path: join(teamDir, 'memory', 'x.md'), content: 'x' }))?.block).toBe(true)
  })

  it('根是整个项目目录也不行：放行只认 rules/ 本身', async () => {
    const wideRoot = createHardBoundaryHook({ workingDir: teamDir, assignedRoot: teamDir, teamId: 'team-1' })
    expect((await call(wideRoot, 'write', { path: join(teamDir, 'team.md'), content: 'x' }))?.block).toBe(true)
  })

  it('别的项目的 rules/：拒', async () => {
    const foreign = createHardBoundaryHook({ workingDir: otherRules, assignedRoot: otherRules, teamId: 'team-1' })
    expect((await call(foreign, 'write', { path: join(otherRules, 'mask.ts'), content: 'x' }))?.block).toBe(true)
  })

  it('项目里的对话自己（没有 assignedRoot）写 rules/：仍然拒', () => {
    const verdict = assessToolScope('write', { path: join(rulesDir, 'mask.ts'), content: 'x' }, { teamId: 'team-1', workingDir: join(teamDir, 'shared') })
    expect(verdict?.level).toBe('risky')
  })
})
