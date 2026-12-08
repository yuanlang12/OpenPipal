import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectTeamDataPaths, isAllowedTeamDataPath, packTeamData, unpackTeamData } from '../../src/main/team-transfer'

const TEAM = 'a7a7a7a7-0000-4000-8000-000000000071'
const LEAD = 'b8b8b8b8-0000-4000-8000-000000000072'
const MAKER = 'c9c9c9c9-0000-4000-8000-000000000073'
const MAIN = 'd1d1d1d1-0000-4000-8000-000000000074'
const OTHER = 'e2e2e2e2-0000-4000-8000-000000000075'

const roots: string[] = []
const root = (): string => { const dir = mkdtempSync(join(tmpdir(), 'op-transfer-')); roots.push(dir); return dir }
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }) })

function put(base: string, rel: string, content: string): void {
  mkdirSync(join(base, rel, '..'), { recursive: true })
  writeFileSync(join(base, rel), content)
}

/** 一个成了形的团队：团队目录、两位成员、一条对话的附件和产物、一条自动化；外加不相干的东西 */
function seed(data: string): Array<{ id: string; teamId?: string; title: string }> {
  put(data, `teams/${TEAM}/team.md`, `---\nname: 读书会\nlead: ${LEAD}\nmembers: ${LEAD}, ${MAKER}\n---\n\n章程\n`)
  put(data, `teams/${TEAM}/memory/海报.md`, '横版')
  put(data, `teams/${TEAM}/shared/做海报-xx/index.html`, '<h1>海报</h1>')
  put(data, `agents/${LEAD}/agent.md`, '# 组长')
  put(data, `agents/${MAKER}/agent.md`, '# 设计')
  put(data, `agents/${OTHER}/agent.md`, '# 不在团队里')
  put(data, `conversations/artifacts/${MAIN}/a.png`, 'png')
  put(data, `outputs/${MAIN}/poster.pdf`, 'pdf')
  put(data, `outputs/${OTHER}/x.pdf`, 'other')
  put(data, 'tasks/t-team.json', JSON.stringify({ id: 't-team', teamId: TEAM, name: '每周复盘' }))
  put(data, 'tasks/t-other.json', JSON.stringify({ id: 't-other', name: '别的' }))
  put(data, 'config.json', '{"apiKey":"secret"}')
  return [
    { id: MAIN, teamId: TEAM, title: '主对话' },
    { id: OTHER, title: '不相干的对话' }
  ]
}

const keepTrash = (trashed: string[]) => async (path: string): Promise<void> => { trashed.push(path); rmSync(path, { recursive: true, force: true }) }

describe('团队打包：只收这个团队的东西', () => {
  it('老团队：团队目录、team.md 里还写着的组长和成员、这个团队的对话附件和产物、绑团队的自动化；别的一样不带', () => {
    const data = root()
    seed(data)
    expect(collectTeamDataPaths(data, TEAM, [MAIN]).sort()).toEqual([
      `agents/${LEAD}`, `agents/${MAKER}`, `conversations/artifacts/${MAIN}`, `outputs/${MAIN}`, 'tasks/t-team.json', `teams/${TEAM}`
    ].sort())
  })

  it('新项目（team.md 里没有 lead / members，2026-12-01 起项目里没有成员）：一个 Pal 都不带，搬回来也不补', async () => {
    const from = root()
    put(from, `teams/${TEAM}/team.md`, '---\nname: 读书会\ntier: auto\n---\n\n章程\n')
    put(from, `agents/${OTHER}/agent.md`, '# 不在项目里')
    put(from, `outputs/${MAIN}/poster.pdf`, 'pdf')
    expect(collectTeamDataPaths(from, TEAM, [MAIN]).sort()).toEqual([`outputs/${MAIN}`, `teams/${TEAM}`].sort())
    const bundle = await packTeamData(from, TEAM, [{ id: MAIN, teamId: TEAM, title: '主对话' } as never])
    const to = root()
    const result = await unpackTeamData(to, TEAM, bundle, keepTrash([]))
    expect(result).toEqual({ conversations: 1, tasks: 0, addedAgents: [] })
    expect(existsSync(join(to, 'agents'))).toBe(false)
    expect(readFileSync(join(to, 'teams', TEAM, 'team.md'), 'utf8')).toContain('name: 读书会')
  })

  it('任务的仓库副本（对象借本机源仓库读）不进包，旁边的成果照带', async () => {
    const from = root()
    put(from, `teams/${TEAM}/team.md`, '---\nname: 读书会\n---\n')
    put(from, `teams/${TEAM}/shared/改登录页-ab12/ACCEPTANCE.md`, '1. 能登录')
    put(from, `teams/${TEAM}/shared/改登录页-ab12/shop-web/.git/objects/info/alternates`, '/Users/me/code/shop-web/.git/objects\n')
    put(from, `teams/${TEAM}/shared/改登录页-ab12/shop-web/node_modules/x/index.js`, 'x')
    put(from, `teams/${TEAM}/shared/改登录页-ab12/shop-web/src/login.ts`, 'export {}')
    const to = root()
    await unpackTeamData(to, TEAM, await packTeamData(from, TEAM, []), keepTrash([]))
    expect(readFileSync(join(to, 'teams', TEAM, 'shared', '改登录页-ab12', 'ACCEPTANCE.md'), 'utf8')).toBe('1. 能登录')
    expect(existsSync(join(to, 'teams', TEAM, 'shared', '改登录页-ab12', 'shop-web'))).toBe(false)
  })

  it('打出来的包放进另一个数据根：内容一样，对话写成单个 JSON，不相干的和凭据没跟过去', async () => {
    const from = root()
    const conversations = seed(from)
    const bundle = await packTeamData(from, TEAM, conversations)
    const to = root()
    const result = await unpackTeamData(to, TEAM, bundle, keepTrash([]))
    expect(result).toEqual({ conversations: 1, tasks: 1, addedAgents: [LEAD, MAKER].sort() })
    expect(readFileSync(join(to, `teams/${TEAM}/shared/做海报-xx/index.html`), 'utf8')).toBe('<h1>海报</h1>')
    expect(JSON.parse(readFileSync(join(to, `conversations/${MAIN}.json`), 'utf8'))).toMatchObject({ id: MAIN, teamId: TEAM, title: '主对话' })
    expect(readFileSync(join(to, `outputs/${MAIN}/poster.pdf`), 'utf8')).toBe('pdf')
    for (const rel of [`conversations/${OTHER}.json`, `outputs/${OTHER}`, `agents/${OTHER}`, 'tasks/t-other.json', 'config.json']) expect(existsSync(join(to, rel)), rel).toBe(false)
  })

  it('放回本机：团队目录和对话换成包里的（旧的进废纸篓），本机已有的成员不覆盖', async () => {
    const cloud = root()
    const conversations = seed(cloud)
    put(cloud, `teams/${TEAM}/memory/新记的.md`, '云上记的')
    put(cloud, `agents/${MAKER}/agent.md`, '# 设计（云上改过）')
    const bundle = await packTeamData(cloud, TEAM, [{ ...conversations[0], title: '云上改过的主对话' }])
    const mac = root()
    seed(mac)
    put(mac, `conversations/${MAIN}.json`, JSON.stringify({ id: MAIN, teamId: TEAM, title: '本机旧的' }))
    const trashed: string[] = []
    const result = await unpackTeamData(mac, TEAM, bundle, keepTrash(trashed))
    expect(result.addedAgents).toEqual([])
    expect(readFileSync(join(mac, `teams/${TEAM}/memory/新记的.md`), 'utf8')).toBe('云上记的')
    expect(JSON.parse(readFileSync(join(mac, `conversations/${MAIN}.json`), 'utf8')).title).toBe('云上改过的主对话')
    expect(readFileSync(join(mac, `agents/${MAKER}/agent.md`), 'utf8')).toBe('# 设计')
    expect(trashed).toContain(join(mac, 'teams', TEAM))
    expect(trashed).toContain(join(mac, 'conversations', `${MAIN}.json`))
    // 不相干的原样在
    expect(readFileSync(join(mac, `outputs/${OTHER}/x.pdf`), 'utf8')).toBe('other')
    expect(existsSync(join(mac, 'tmp')) ? execFileSync('ls', [join(mac, 'tmp')]).toString().trim() : '').toBe('') // 临时目录收拾干净
  })
})

describe('放回来的包是外面来的：不对就整包不收', () => {
  async function tarOf(build: (dir: string) => void): Promise<Buffer> {
    const dir = root()
    build(dir)
    const out = join(root(), 'x.tgz')
    execFileSync('tar', ['-czf', out, '-C', dir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    return readFileSync(out)
  }

  it('名单外的路径', async () => {
    const bundle = await tarOf(dir => { put(dir, `teams/${TEAM}/team.md`, 'x'); put(dir, 'config.json', '{}') })
    await expect(unpackTeamData(root(), TEAM, bundle, keepTrash([]))).rejects.toThrow('config.json')
  })

  it('别的团队的目录', async () => {
    const bundle = await tarOf(dir => { put(dir, `teams/${TEAM}/team.md`, 'x'); put(dir, 'teams/other-team/team.md', 'x') })
    await expect(unpackTeamData(root(), TEAM, bundle, keepTrash([]))).rejects.toThrow('teams/other-team')
  })

  it('链接（可能指到数据根外面）', async () => {
    const bundle = await tarOf(dir => { put(dir, `teams/${TEAM}/team.md`, 'x'); symlinkSync('/etc', join(dir, 'teams', TEAM, 'shared')) })
    await expect(unpackTeamData(root(), TEAM, bundle, keepTrash([]))).rejects.toThrow('链接')
  })

  it('不属于这个团队的对话 / 自动化', async () => {
    const conv = await tarOf(dir => { put(dir, `teams/${TEAM}/team.md`, 'x'); put(dir, `conversations/${OTHER}.json`, JSON.stringify({ id: OTHER })) })
    await expect(unpackTeamData(root(), TEAM, conv, keepTrash([]))).rejects.toThrow('不属于这个项目的对话')
    const task = await tarOf(dir => { put(dir, `teams/${TEAM}/team.md`, 'x'); put(dir, 'tasks/t1.json', JSON.stringify({ id: 't1', teamId: 'other' })) })
    await expect(unpackTeamData(root(), TEAM, task, keepTrash([]))).rejects.toThrow('不属于这个项目的自动化')
  })

  it('路径规则本身', () => {
    expect(isAllowedTeamDataPath(`teams/${TEAM}/memory/a.md`, TEAM)).toBe(true)
    expect(isAllowedTeamDataPath(`./teams/${TEAM}/`, TEAM)).toBe(true)
    expect(isAllowedTeamDataPath(`teams/${TEAM}/../x`, TEAM)).toBe(false)
    expect(isAllowedTeamDataPath('/etc/passwd', TEAM)).toBe(false)
    expect(isAllowedTeamDataPath('conversations/artifacts/abc/x.png', TEAM)).toBe(true)
    expect(isAllowedTeamDataPath('conversations/abc.json', TEAM)).toBe(true)
    expect(isAllowedTeamDataPath('conversations/abc.jsonl', TEAM)).toBe(false)
    expect(isAllowedTeamDataPath('sessions-v4/logs/x.jsonl', TEAM)).toBe(false)
    expect(isAllowedTeamDataPath('remote-access.json', TEAM)).toBe(false)
  })
})
