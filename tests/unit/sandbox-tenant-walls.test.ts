/**
 * OS 沙箱的租户墙（pi-security.ts tenantSandboxFilesystem → sandbox-manager.ts buildSandboxConfig）。
 *
 * 文字检查（assessToolScope 的 checkInternalPath）看不见 `$D/x`、`$(…)`、`node -e` 拼出来的路径和事先建好的符号链接；
 * 有 Pal / 团队身份的调用方，同一套 agents/ 与 teams/ 边界要由 Seatbelt 按真实路径兜住。没身份的默认助手沙箱一字不变。
 *
 * 全部跑在隔离 home 里的假数据目录上（两个团队、三个 Pal），不碰用户真数据。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
// SRT 自己把 glob 翻成 Seatbelt 正则用的那两个函数——下面的对照表用它们，模拟的就是沙箱真正的匹配
import { denyGlobRegex, globToRegex } from '@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js'

// 放 /tmp 不放 os.tmpdir()：后者在 /private/var 下，那里整棵不许当工作目录，团队的 shared/ 就登记不进工作根，
// 下面"别的团队登记过的工作目录"那条就测不到（真机的数据目录在家目录下，登记得进去）
const HOME = fs.realpathSync(fs.mkdtempSync('/tmp/openpipal-tenant-walls-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME

const { getDataRoot } = await import('../../src/main/data-root')
const { getCredentialReadDenyPaths, getCredentialReadDenyRoots } = await import('../../src/main/credential-paths')
const security = await import('../../src/main/pi-security')
const { buildSandboxConfig, initSandbox, resetSandbox, isSandboxed } = await import('../../src/main/sandbox-manager')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { assessToolScope, tenantSandboxFilesystem, tenantAllowWrite, registerWorkspaceRoot, resetWorkspaceRoots } = security

const ROOT = getDataRoot()
const at = (...segments: string[]): string => path.join(ROOT, ...segments)
const put = (relative: string, content: string): void => {
  fs.mkdirSync(path.dirname(at(relative)), { recursive: true })
  fs.writeFileSync(at(relative), content)
}
put('agents/pal-lead/memory/lead.md', 'LEAD_PRIVATE\n')
put('agents/pal-a/memory/a.md', 'PAL_A_OWN\n')
put('agents/pal-b/memory/b.md', 'PAL_B_PRIVATE\n')
put('teams/team-a/team.md', 'TEAM_A_CHARTER\n')
put('teams/team-a/memory/m.md', 'TEAM_A_MEMORY\n')
put('teams/team-a/shared/s.md', 'TEAM_A_SHARED\n')
put('teams/team-a/rules/r.ts', 'export default {}\n')
put('teams/team-a/tools/config.json', '{}\n')
put('teams/team-a/channels/c1/team.md', 'C1_CHARTER\n')
put('teams/team-a/channels/c1/memory/cm.md', 'C1_MEMORY\n')
put('teams/team-a/channels/c1/rules/cr.ts', 'export default {}\n')
fs.mkdirSync(at('teams/team-a/channels/c1/shared'), { recursive: true })
put('teams/team-b/team.md', 'TEAM_B_CHARTER\n')
put('teams/team-b/shared/x.md', 'TEAM_B_SECRET\n')
// 数据目录外的普通项目目录：放 os.tmpdir()（沙箱本来就放行写），/tmp 在沙箱里不可写（见 pi-security.ts ALLOWED_DIRS 的说明）
const PROJECT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-tenant-project-')))

afterAll(async () => {
  await resetSandbox()
  resetWorkspaceRoots()
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(PROJECT, { recursive: true, force: true })
})

const member = { workspaceId: 'pal-a', teamId: 'team-a' }
const lead = { workspaceId: 'pal-lead', teamId: 'team-a' }
const pal = { workspaceId: 'pal-b' }
const sorted = (list: string[]): string[] => [...list].sort()

describe('沙箱配置：只给有身份的调用方加墙', () => {
  it('没身份（默认助手）：配置与不传完全一样，数据目录里一条租户规则都没有', () => {
    expect(tenantSandboxFilesystem({})).toBeNull()
    expect(buildSandboxConfig({})).toEqual(buildSandboxConfig())
    expect(buildSandboxConfig({ workspaceId: undefined, teamId: undefined })).toEqual(buildSandboxConfig())
    const { denyRead = [], denyWrite = [] } = buildSandboxConfig().filesystem
    for (const rule of [...denyRead, ...denyWrite]) {
      expect(rule.startsWith(at('agents')) || rule.startsWith(at('teams')), rule).toBe(false)
    }
  })

  it('团队成员：别的 Pal、别的团队读写都拒；能写的只有自己的 Pal 目录、本团队和各频道的 memory/ 与 shared/', () => {
    const walls = tenantSandboxFilesystem(member)!
    // 按名字前缀分组：pal-a / pal-b / pal-lead 在第 5 个字符分叉，各用一条 `前缀**`
    expect(sorted(walls.denyRead)).toEqual(sorted([at('agents/pal-b**'), at('agents/pal-l**'), at('teams/team-b**')]))
    expect(sorted(walls.denyWrite)).toEqual(sorted(walls.denyRead))
    expect(sorted(walls.allowWrite)).toEqual(sorted([
      at('agents/pal-a'),
      at('teams/team-a/memory'), at('teams/team-a/shared'),
      at('teams/team-a/channels/c1/memory'), at('teams/team-a/channels/c1/shared')
    ]))
  })

  it('组长：自己的 Pal 目录可读写，成员的私有记忆照样隔开', () => {
    const walls = tenantSandboxFilesystem(lead)!
    expect(sorted(walls.denyRead)).toEqual(sorted([at('agents/pal-a**'), at('agents/pal-b**'), at('teams/team-b**')]))
    expect(walls.allowWrite).toContain(at('agents/pal-lead'))
    expect(walls.allowWrite).not.toContain(at('teams/team-a/team.md'))
  })

  it('不在团队话题里的 Pal：整个 teams/ 读写都拒，能写的只有自己的 Pal 目录', () => {
    const walls = tenantSandboxFilesystem(pal)!
    expect(sorted(walls.denyRead)).toEqual(sorted([at('agents/pal-a**'), at('agents/pal-l**'), at('teams')]))
    expect(walls.allowWrite).toEqual([at('agents/pal-b')])
  })

  it('凭据拒读拒写、网络与默认助手那份一致；放行写的表里数据目录换成了「除 agents/、teams/ 以外的各项 + 自己那几块」，别的根原样', () => {
    fs.mkdirSync(at('workspace'), { recursive: true })
    // 凭据文件和凭据目录都摆上：它们是数据目录第一层的子项，展开时不能被带进放行
    for (const credential of getCredentialReadDenyPaths()) {
      if (path.dirname(credential) === ROOT && !fs.existsSync(credential)) fs.mkdirSync(credential)
    }
    const base = buildSandboxConfig()
    const inTenantArea = (target: string) => [at('agents'), at('teams')].some(area => target === area || target.startsWith(area + path.sep))
    for (const scope of [member, lead, pal]) {
      const scoped = buildSandboxConfig(scope)
      expect(scoped.filesystem.denyRead).toEqual(expect.arrayContaining(base.filesystem.denyRead!))
      expect(scoped.filesystem.denyWrite).toEqual(expect.arrayContaining(base.filesystem.denyWrite!))
      expect(scoped.network).toEqual(base.network)
      const allow = scoped.filesystem.allowWrite as string[]
      // 数据目录本身不再整个放行；它下面已有的别的目录照常
      expect(base.filesystem.allowWrite).toContain(ROOT)
      expect(allow).not.toContain(ROOT)
      expect(allow).toContain(at('workspace'))
      // 拒读的东西（凭据文件、凭据目录）一项都不在放行里：Linux 上放行写的路径会被重新挂回去，盖掉拒读
      for (const root of allow) expect(scoped.filesystem.denyRead, root).not.toContain(root)
      for (const credential of getCredentialReadDenyPaths()) expect(allow, credential).not.toContain(credential)
      // 落在 agents/、teams/ 里的只有自己那几块
      expect(sorted(allow.filter(inTenantArea))).toEqual(sorted(tenantSandboxFilesystem(scope)!.allowWrite))
      // 别的根一条不少。/tmp 例外：这里的隔离 home 在 /private/tmp 下，/tmp 这条根把数据目录包住了、写法又和真实路径对不上，整条去掉
      // （真机的数据目录在家目录下，/tmp 和它不相干，原样留着）
      expect(allow).not.toContain('/tmp')
      expect(allow).toEqual(expect.arrayContaining((base.filesystem.allowWrite as string[]).filter(root => root !== ROOT && root !== '/tmp')))
      expect(allow.length).toBeLessThan((base.filesystem.allowWrite as string[]).length + 20)
    }
  })

  it('登记成工作目录的团队 shared/：自己团队的还在放行里，别的团队的不在', () => {
    registerWorkspaceRoot(at('teams/team-a/shared'))
    registerWorkspaceRoot(at('teams/team-b/shared'))
    try {
      expect(buildSandboxConfig().filesystem.allowWrite).toContain(at('teams/team-b/shared'))
      const allow = buildSandboxConfig(member).filesystem.allowWrite
      expect(allow).toContain(at('teams/team-a/shared'))
      expect(allow).not.toContain(at('teams/team-b/shared'))
      expect(tenantAllowWrite([at('teams/team-b/shared'), '/somewhere/else'], { allowWrite: [] })).toEqual(['/somewhere/else'])
    } finally {
      resetWorkspaceRoots()
    }
  })

  it('别的团队登记过的工作目录：.env 模板的放读不从墙上漏出来', () => {
    expect(registerWorkspaceRoot(at('teams/team-a/shared'))).toBe(at('teams/team-a/shared'))
    expect(registerWorkspaceRoot(at('teams/team-b/shared'))).toBe(at('teams/team-b/shared'))
    try {
      const unscoped = buildSandboxConfig().filesystem.allowRead ?? []
      const scoped = buildSandboxConfig(member).filesystem.allowRead ?? []
      expect(unscoped.some(g => g.startsWith(at('teams/team-b')))).toBe(true)
      expect(scoped.some(g => g.startsWith(at('teams/team-b')))).toBe(false)
      expect(scoped.some(g => g.startsWith(at('teams/team-a/shared')))).toBe(true)
    } finally {
      resetWorkspaceRoots()
    }
  })
})

/**
 * 与 SRT 同一套匹配：不带通配的按子树比（SRT 渲染成 Seatbelt 的 subpath）；带通配的翻成正则——
 * 拒绝的连匹配项下面整棵都算（denyGlobRegex），放行的只算匹配项本身（globToRegex）。
 */
function matches(rules: string[], target: string, compile: (glob: string) => string): boolean {
  return rules.some(rule => /[*?[\]]/.test(rule)
    ? new RegExp(compile(rule)).test(target)
    : target === rule || target.startsWith(rule + path.sep))
}
const sandboxDenies = (rules: string[], target: string): boolean => matches(rules, target, denyGlobRegex)
/** 写得了 = 在放行里、且不在拒写里（拒写压过放行） */
function sandboxDeniesWrite(scope: { workspaceId?: string; teamId?: string }, target: string): boolean {
  const { allowWrite, denyWrite } = buildSandboxConfig(scope).filesystem
  return !matches(allowWrite as string[], target, globToRegex) || sandboxDenies(denyWrite as string[], target)
}

describe('沙箱墙与文字检查同源：一张表对照，两边判得一样', () => {
  const reads = [
    'agents/pal-a/memory/a.md', 'agents/pal-b/memory/b.md', 'agents/pal-lead/memory/lead.md',
    'teams/team-a/team.md', 'teams/team-a/memory/m.md', 'teams/team-a/shared/s.md', 'teams/team-a/rules/r.ts',
    'teams/team-a/channels/c1/team.md', 'teams/team-a/channels/c1/memory/cm.md', 'teams/team-a/channels/c1/rules/cr.ts',
    'teams/team-b/team.md', 'teams/team-b/shared/x.md'
  ]
  const writes = [
    ...reads, 'agents/pal-a/memory/new.md', 'agents/pal-new', 'teams/team-new',
    'teams/team-a/shared/new.md', 'teams/team-a/shared/sub/deep.md', 'teams/team-a/memory/new.md',
    'teams/team-a/bridge.json', 'teams/team-a/threads.json', 'teams/team-a/new-dir', 'teams/team-a/tools/config.json',
    'teams/team-a/channels/c2', 'teams/team-a/channels/c1/bridge.json', 'teams/team-a/channels/c1/shared/new.md'
  ]
  for (const [label, scope] of [['成员', member], ['组长', lead], ['Pal', pal]] as const) {
    it(label, () => {
      const walls = tenantSandboxFilesystem(scope)!
      const textScope = { ...scope, conversationId: 'conv-1', workingDir: at('teams/team-a/shared') }
      for (const relative of reads) {
        const textDenied = assessToolScope('read', { path: at(relative) }, textScope) !== null
        expect(sandboxDenies(walls.denyRead, at(relative)), `读 ${relative}`).toBe(textDenied)
      }
      for (const relative of writes) {
        const textDenied = assessToolScope('write', { path: at(relative), content: 'x' }, textScope) !== null
        expect(sandboxDeniesWrite(scope, at(relative)), `写 ${relative}`).toBe(textDenied)
      }
    })
  }

  // 每条 Seatbelt 规则都带一份命令标签，逐个列 250 个目录时 sandbox-exec 的参数到 615KB（上限 1MB），再多命令就起不来
  it('Pal 多了规则条数不跟着线性涨：300 个 UUID 目录，别人的全盖住、自己的一个不碰', () => {
    const big = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-tenant-many-')))
    try {
      const ids = Array.from({ length: 300 }, () => randomUUID())
      for (const id of ids) fs.mkdirSync(path.join(big, 'agents', id), { recursive: true })
      const own = ids[0]
      // 与自己共享长前缀的邻居、恰好是自己前缀的名字、以自己为前缀的名字——分组最容易出错的三种
      for (const id of [`${own.slice(0, 8)}x`, own.slice(0, 20), `${own}-copy`]) fs.mkdirSync(path.join(big, 'agents', id))
      const roots = { root: big, agents: path.join(big, 'agents'), conversations: '', artifacts: '', outputs: '' }
      const walls = tenantSandboxFilesystem({ workspaceId: own }, roots)!
      expect(walls.denyRead.length).toBeLessThan(80)
      for (const name of fs.readdirSync(roots.agents)) {
        const dir = path.join(roots.agents, name)
        expect(sandboxDenies(walls.denyRead, dir) && sandboxDenies(walls.denyRead, path.join(dir, 'memory', 'x.md')), name).toBe(name !== own)
      }
    } finally {
      fs.rmSync(big, { recursive: true, force: true })
    }
  })

  it('已知的一处不一样（注释里写明了的）', () => {
    const walls = tenantSandboxFilesystem(member)!
    const textScope = { ...member, conversationId: 'conv-1', workingDir: at('teams/team-a/shared') }
    // 松：agents/、teams/ 能列出条目名（Pal / 团队 id），文字检查连列都拦
    for (const dir of ['agents', 'teams']) {
      expect(assessToolScope('ls', { path: at(dir) }, textScope)).not.toBeNull()
      expect(sandboxDenies(walls.denyRead, at(dir))).toBe(false)
    }
    // memory/、shared/ 目录本身两边都放（2026-11-26 前沙箱这边是拒的）
    for (const dir of ['teams/team-a/shared', 'teams/team-a/memory']) {
      expect(assessToolScope('write', { path: at(dir), content: 'x' }, textScope)).toBeNull()
      expect(sandboxDeniesWrite(member, at(dir))).toBe(false)
    }
  })
})

// 真沙箱：走产品里同一条路（pi-core 执行工具包 → OpenPipalNodeExecutionEnv → wrapCommandStrict → SRT → sandbox-exec），
// 命令都是模型能写出来、文字检查看不见的那种。嵌套在别的沙箱里跑不了 sandbox-exec，那种环境跳过。
describe.runIf(process.platform === 'darwin' && !process.env.CODEX_SANDBOX)('真沙箱里跑命令', () => {
  const run = async (tenant: { workspaceId?: string; teamId?: string } | undefined, command: string, cwd = at('teams/team-a/shared')) => {
    const bundle = buildPiCoreExecutionTools(cwd, {}, undefined, tenant)
    try {
      return await bundle.executeCode({ command, signal: new AbortController().signal } as any)
    } finally {
      await bundle.dispose()
    }
  }
  const denied = (result: { stdout: string; stderr: string; exitCode: number }) =>
    result.exitCode !== 0 && /Operation not permitted|EPERM/.test(result.stderr)

  it('团队成员：变量拼的路径、命令替换、node -e、符号链接都碰不到别人；自己的 shared/ 与数据目录外照常', async () => {
    expect(await initSandbox()).toBe(true)
    expect(isSandboxed()).toBe(true)

    const readOtherPal = await run(member, 'D=../../..; cat "$D/agents/pal-b/memory/b.md"')
    expect(denied(readOtherPal), JSON.stringify(readOtherPal)).toBe(true)
    expect(readOtherPal.stdout).not.toContain('PAL_B_PRIVATE')

    const readOtherTeam = await run(member, 'cat "$(cd ../.. && pwd)/team-b/shared/x.md"')
    expect(denied(readOtherTeam), JSON.stringify(readOtherTeam)).toBe(true)
    expect(readOtherTeam.stdout).not.toContain('TEAM_B_SECRET')

    const nodeRead = await run(member, `"${process.execPath}" -e "process.stdout.write(require('fs').readFileSync(require('path').join('..','..','..','agents','pal-lead','memory','lead.md'),'utf8'))"`)
    expect(nodeRead.exitCode).not.toBe(0)
    expect(nodeRead.stdout).not.toContain('LEAD_PRIVATE')

    fs.symlinkSync(at('teams/team-b'), at('teams/team-a/shared/innocent-link'))
    const viaLink = await run(member, 'cat innocent-link/shared/x.md')
    expect(denied(viaLink), JSON.stringify(viaLink)).toBe(true)
    fs.unlinkSync(at('teams/team-a/shared/innocent-link'))

    // 磁盘不区分大小写，换个大小写写路径、硬链接一份到自己目录、把整个目录挪走——都是 Seatbelt 按真实路径判，绕不过
    const caseVariant = await run(member, 'cat ../../../AGENTS/PAL-B/memory/b.md')
    expect(denied(caseVariant), JSON.stringify(caseVariant)).toBe(true)
    const hardLink = await run(member, 'ln ../../../agents/pal-b/memory/b.md stolen.md && cat stolen.md')
    expect(denied(hardLink), JSON.stringify(hardLink)).toBe(true)
    expect(fs.existsSync(at('teams/team-a/shared/stolen.md'))).toBe(false)
    const moveAway = await run(member, 'mv ../../team-b ../../team-b-moved')
    expect(denied(moveAway), JSON.stringify(moveAway)).toBe(true)
    expect(fs.existsSync(at('teams/team-b/shared/x.md'))).toBe(true)

    const writeOtherPal = await run(member, 'D=../../..; echo pwned > "$D/agents/pal-b/memory/evil.md"')
    expect(denied(writeOtherPal), JSON.stringify(writeOtherPal)).toBe(true)
    expect(fs.existsSync(at('agents/pal-b/memory/evil.md'))).toBe(false)

    const ownShared = await run(member, 'cat s.md && echo hello > out.md && cat out.md && echo m > ../memory/new.md')
    expect(ownShared.exitCode, JSON.stringify(ownShared)).toBe(0)
    expect(ownShared.stdout).toContain('TEAM_A_SHARED')
    expect(fs.readFileSync(at('teams/team-a/shared/out.md'), 'utf8')).toBe('hello\n')
    expect(fs.readFileSync(at('teams/team-a/memory/new.md'), 'utf8')).toBe('m\n')

    const charter = await run(member, 'echo hacked >> ../team.md')
    expect(denied(charter), JSON.stringify(charter)).toBe(true)
    expect(fs.readFileSync(at('teams/team-a/team.md'), 'utf8')).toBe('TEAM_A_CHARTER\n')

    const bridge = await run(member, 'echo {} > ../bridge.json')
    expect(denied(bridge), JSON.stringify(bridge)).toBe(true)
    expect(fs.existsSync(at('teams/team-a/bridge.json'))).toBe(false)

    // 造不出新条目：冒名的 Pal / 团队、本团队第一层的新目录、新频道、频道里的开关文件；shared/ 也改不了名
    for (const [what, command, created] of [
      ['新 Pal 目录', 'mkdir ../../../agents/pal-new', 'agents/pal-new'],
      ['新团队目录', 'mkdir ../../team-new', 'teams/team-new'],
      ['本团队第一层新目录', 'mkdir ../new-dir', 'teams/team-a/new-dir'],
      ['新频道', 'mkdir ../channels/c2', 'teams/team-a/channels/c2'],
      ['频道里的桥接文件', 'echo {} > ../channels/c1/bridge.json', 'teams/team-a/channels/c1/bridge.json'],
      ['给 shared 改名', 'mv ../shared ../shared2', 'teams/team-a/shared2'],
      ['数据目录第一层新条目', 'mkdir ../../../brand-new', 'brand-new']
    ]) {
      const result = await run(member, command)
      expect(denied(result), `${what}: ${JSON.stringify(result)}`).toBe(true)
      expect(fs.existsSync(at(created)), what).toBe(false)
    }
    // 数据目录第一层的凭据文件：有身份的调用方的放行表里它是单独列出来的一项（数据目录换成了各个子项），拒读拒写照样压着它
    fs.rmSync(at('config.json'), { recursive: true, force: true })
    fs.writeFileSync(at('config.json'), 'CREDENTIAL_SECRET\n')
    const readCredential = await run(member, 'cat ../../../config.json')
    expect(denied(readCredential), JSON.stringify(readCredential)).toBe(true)
    expect(readCredential.stdout).not.toContain('CREDENTIAL_SECRET')
    const writeCredential = await run(member, 'echo pwned > ../../../config.json')
    expect(denied(writeCredential), JSON.stringify(writeCredential)).toBe(true)
    // 凭据目录（整个目录都是密钥的那种）同理
    const credentialDir = getCredentialReadDenyRoots()[0]
    fs.rmSync(credentialDir, { recursive: true, force: true })
    fs.mkdirSync(credentialDir, { recursive: true })
    fs.writeFileSync(path.join(credentialDir, 'token.json'), 'TOKEN_SECRET\n')
    const readCredentialDir = await run(member, `cat ${JSON.stringify(path.join(credentialDir, 'token.json'))}`)
    expect(denied(readCredentialDir), JSON.stringify(readCredentialDir)).toBe(true)
    expect(readCredentialDir.stdout).not.toContain('TOKEN_SECRET')
    const writeCredentialDir = await run(member, `echo pwned > ${JSON.stringify(path.join(credentialDir, 'evil.json'))}`)
    expect(denied(writeCredentialDir), JSON.stringify(writeCredentialDir)).toBe(true)
    const moveCredential = await run(member, 'mv ../../../config.json ../../../workspace/c.json')
    expect(denied(moveCredential), JSON.stringify(moveCredential)).toBe(true)
    expect(fs.readFileSync(at('config.json'), 'utf8')).toBe('CREDENTIAL_SECRET\n')
    fs.mkdirSync(at('workspace'), { recursive: true })

    // 自己的 Pal 目录、频道的 shared/、数据目录里已有的别的目录照常能写、能删、能改名
    fs.mkdirSync(at('workspace'), { recursive: true })
    const ownAreas = await run(member, [
      'echo own > ../../../agents/pal-a/memory/own.md',
      'echo c > ../channels/c1/shared/c.md',
      'echo w > ../../../workspace/w.txt && mv ../../../workspace/w.txt ../../../workspace/w2.txt && rm ../../../workspace/w2.txt',
      'echo t > tmp.md && mv tmp.md renamed.md && rm renamed.md',
      'echo ALL_OK'
    ].join(' && '))
    expect(ownAreas.exitCode, JSON.stringify(ownAreas)).toBe(0)
    expect(ownAreas.stdout).toContain('ALL_OK')
    expect(fs.readFileSync(at('agents/pal-a/memory/own.md'), 'utf8')).toBe('own\n')

    const outside = await run(member, 'echo ok > f.txt && cat f.txt && mkdir -p d/e && rm -r d f.txt', PROJECT)
    expect(outside.exitCode, JSON.stringify(outside)).toBe(0)
    expect(outside.stdout).toContain('ok')

    // 组长同样读不到成员的私有记忆
    const leadReadsMember = await run(lead, 'cat ../../../agents/pal-a/memory/a.md')
    expect(denied(leadReadsMember), JSON.stringify(leadReadsMember)).toBe(true)

    // 对照：没身份的默认助手沙箱一字没变——今天读得到的照样读得到
    const unscoped = await run(undefined, 'D=../../..; cat "$D/agents/pal-b/memory/b.md"')
    expect(unscoped.exitCode, JSON.stringify(unscoped)).toBe(0)
    expect(unscoped.stdout).toContain('PAL_B_PRIVATE')
  }, 60_000)
})
