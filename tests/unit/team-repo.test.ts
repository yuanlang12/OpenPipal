/**
 * 项目任务的仓库副本（main/team-repo.ts）：真沙箱、真 git，不花钱。
 * 验的是对用的人成立的事：几条任务和主人的工作区互不覆盖、任务提交得了、主人没提交的改动不动、任务动不了主人的仓库、
 * 仓库配置里夹带的命令不会在沙箱外执行、也借不到写主人仓库的权限。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TaskRepo } from '../../src/main/team-repo'

const REPO = process.cwd()
const HOME = fs.realpathSync(fs.mkdtempSync('/tmp/openpipal-team-repo-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => REPO, getVersion: () => '0.0.0-test', getPath: () => HOME }, BrowserWindow: class {} }))

const { getDataRoot } = await import('../../src/main/data-root')
const { initSandbox, resetSandbox, isSandboxed } = await import('../../src/main/sandbox-manager')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const store = await import('../../src/main/team-store')
const repo = await import('../../src/main/team-repo')
const { registerWorkspaceRoot, resetWorkspaceRoots } = await import('../../src/main/pi-security')
const { teamAcceptanceGoal } = await import('../../src/main/team-acceptance')
const { loadProjectContext } = await import('../../src/main/agent-runtime/project-context')
const conv = await import('../../src/main/conversation-service')
const peer = await import('../../src/main/conversation-peer')
const threads = await import('../../src/main/team-threads')
const { resolveAgentOverrides } = await import('../../src/main/agent-overrides')

const PROJ = path.join(HOME, 'proj')
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8' }).trim()
let teamId = ''
let shared = ''
const taskFolder = (name: string): string => { const dir = path.join(shared, name); fs.mkdirSync(dir, { recursive: true }); return dir }
/** 像任务的 bash 那样跑一条命令：同一套工具、同一个沙箱身份（keepOut 照 pi-core-tool-bridge 的取法） */
const bash = async (cwd: string, command: string, keepOut = repo.taskRepoSource(cwd), team = teamId): Promise<string> => {
  const tool = buildPiCoreExecutionTools(cwd, {}, undefined, { teamId: team, ...(keepOut ? { keepOut } : {}) }).tools.find(t => t.name === 'bash')!
  try {
    const r = await (tool.execute as (...a: unknown[]) => Promise<{ content: Array<{ text?: string }> }>)('c', { command })
    return r.content.map(c => c.text ?? '').join('')
  } catch (err) { return `ERR ${(err as Error).message}` }
}
/** 一个文件夹里现在的每个文件（不含 .git）：相对路径 → 内容 */
const filesIn = (dir: string): Map<string, string> => new Map(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)))
  .filter(rel => rel !== '.git' && !rel.startsWith(`.git${path.sep}`)) // git 后台整理时 .git 里的锁文件随时冒出来又没了，先筛掉再读
  .map(rel => [rel, fs.readFileSync(path.join(dir, rel), 'utf8')] as [string, string]))
/** 和之前那份比，丢了（不在了或内容变了）的文件 */
const lostFrom = (before: Map<string, string>, dir: string): string[] =>
  Array.from(before).filter(([rel, text]) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8') !== text } catch { return true } }).map(([rel]) => rel)
/** 仓库 .git 里每个文件的内容指纹：引用、HEAD、暂存区、配置、钩子、对象，一个字节都算 */
const gitBytes = (root: string): Map<string, string> => new Map(fs.readdirSync(path.join(root, '.git'), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => path.join(entry.parentPath, entry.name))
  .flatMap(file => { try { return [[path.relative(root, file), createHash('sha1').update(fs.readFileSync(file)).digest('hex')] as [string, string]] } catch { return [] } }))
/** 和之前那份比，.git 里变了、多了、少了的文件 */
const gitChanged = (before: Map<string, string>, root: string): string[] => {
  const after = gitBytes(root)
  return [...Array.from(after).filter(([file, sum]) => before.get(file) !== sum).map(([file]) => file), ...Array.from(before.keys()).filter(file => !after.has(file))]
}
const taskBranches = (root: string): string[] => git(root, 'branch', '--list', 'task/*', '--format=%(refname:short)').split('\n').filter(Boolean)

/** 像主对话开任务那样：一条带 teamId 的对话 + 任务文件夹 + 仓库副本，记进对话记录 */
async function newTask(team: { id: string; shared: string }, title: string, root: string): Promise<{ id: string; repo: TaskRepo }> {
  const c = await conv.createConversation('general', title, undefined, undefined, 'scheduler', { teamId: team.id })
  const folder = path.join(team.shared, title)
  fs.mkdirSync(folder, { recursive: true })
  const made = await repo.createTaskRepo({ teamId: team.id, root, folder, threadId: c.id })
  if (!made.ok || !made.repo) throw new Error(JSON.stringify(made))
  const taskRepo = made.repo
  await conv.mutateConversationConfig(c.id, config => ({ ...config, teamThread: { parent: 'main', folder, repo: taskRepo } }))
  return { id: c.id, repo: taskRepo }
}
const newTeam = (name: string): { id: string; shared: string } => {
  const team = store.createTeam({ name })
  const dir = path.join(getDataRoot(), 'teams', team.id, 'shared')
  fs.mkdirSync(dir, { recursive: true })
  return { id: team.id, shared: dir }
}

beforeAll(async () => {
  await initSandbox()
  teamId = store.createTeam({ name: '仓库项目', charter: 'x' }).id
  shared = path.join(getDataRoot(), 'teams', teamId, 'shared')
  fs.mkdirSync(shared, { recursive: true })
  fs.mkdirSync(path.join(PROJ, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(PROJ, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  fs.writeFileSync(path.join(PROJ, '.gitignore'), 'node_modules\n')
  fs.writeFileSync(path.join(PROJ, 'package-lock.json'), '{}\n')
  fs.writeFileSync(path.join(PROJ, 'app.js'), 'const a = 1\n')
  git(PROJ, 'init', '-q'); git(PROJ, 'add', '.'); git(PROJ, 'commit', '-qm', 'init')
}, 60_000)
afterAll(async () => { await resetSandbox(); fs.rmSync(HOME, { recursive: true, force: true }) })

describe.runIf(process.platform === 'darwin')('任务的仓库副本', () => {
  it('两条任务各有一份：改同一个文件互不覆盖，各自提交得了；主人的工作区和没提交的改动一个字不变；提交由 App 带回主人的仓库', async () => {
    expect(isSandboxed()).toBe(true)
    fs.writeFileSync(path.join(PROJ, 'app.js'), 'const a = "主人正在改"\n')
    const a = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('甲'), threadId: 'aaaaaaaa-1' })
    const b = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('乙'), threadId: 'bbbbbbbb-2' })
    if (!a.ok || !b.ok || !a.repo || !b.repo) throw new Error(JSON.stringify([a, b]))
    expect(a.uncommitted).toBe(1)
    expect(a.repo).toMatchObject({ root: PROJ, branch: 'task/aaaaaaaa' })
    // 副本从最近一次提交开始，不含主人没提交的改动；依赖带过来了
    expect(fs.readFileSync(path.join(a.repo.dir, 'app.js'), 'utf8')).toBe('const a = 1\n')
    expect(fs.existsSync(path.join(a.repo.dir, 'node_modules', 'dep', 'index.js'))).toBe(true)
    const edit = (who: string, dir: string): Promise<string> => bash(dir, `echo "const a = '${who}'" > app.js && echo hacked >> node_modules/dep/index.js && git -c user.name=t -c user.email=t@t commit -qam ${who} && git log --oneline -1`)
    expect(await edit('甲', a.repo.dir)).toContain('甲')
    expect(await edit('乙', b.repo.dir)).toContain('乙')
    expect(fs.readFileSync(path.join(a.repo.dir, 'app.js'), 'utf8')).toContain('甲')
    expect(fs.readFileSync(path.join(b.repo.dir, 'app.js'), 'utf8')).toContain('乙')
    expect(fs.readFileSync(path.join(PROJ, 'app.js'), 'utf8')).toBe('const a = "主人正在改"\n')
    expect(fs.readFileSync(path.join(PROJ, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('module.exports = 1\n')
    // 提交先只在副本里；App 试合并时带回主人的仓库
    expect(git(PROJ, 'log', '--format=%s', '--all')).not.toContain('甲')
    await repo.checkTaskMerge(teamId, a.repo)
    await repo.checkTaskMerge(teamId, b.repo)
    expect(git(PROJ, 'log', '--format=%s', 'task/aaaaaaaa')).toContain('甲')
    expect(git(PROJ, 'log', '--format=%s', 'task/bbbbbbbb')).toContain('乙')
  }, 60_000)

  it('副本是独立的仓库：自己真的 .git、只有任务那一条本地分支、没有指回主人仓库的远端、不和主人的 .git 共用任何文件', async () => {
    const r = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('独立'), threadId: '12121212-0' })
    if (!r.ok || !r.repo) throw new Error(JSON.stringify(r))
    expect(fs.lstatSync(path.join(r.repo.dir, '.git')).isDirectory()).toBe(true)
    expect(git(r.repo.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/')).toBe('refs/heads/task/12121212')
    expect(git(r.repo.dir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/task/12121212')
    expect(git(r.repo.dir, 'rev-parse', 'HEAD')).toBe(r.repo.base)
    expect(git(r.repo.dir, 'remote')).toBe('')
    // 主人那边也有了这条分支（开工时建在起点）
    expect(git(PROJ, 'rev-parse', 'task/12121212')).toBe(r.repo.base)
    // 没有硬链接：副本 .git 里没有哪个文件和主人 .git 里的是同一个（从副本这头写会改到主人那份）
    const inodes = (root: string): Set<number> => new Set(fs.readdirSync(path.join(root, '.git'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => fs.statSync(path.join(entry.parentPath, entry.name)).ino))
    const owner = inodes(PROJ)
    expect(Array.from(inodes(r.repo.dir)).filter(ino => owner.has(ino))).toEqual([])
  }, 60_000)

  it('任务的命令写不到主人的工作区——主对话已经把整个仓库登记成工作目录也一样；自己的提交照常', async () => {
    const r = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('越界'), threadId: 'cccccccc-3' })
    if (!r.ok || !r.repo) throw new Error(JSON.stringify(r))
    registerWorkspaceRoot(PROJ)
    await bash(PROJ, 'echo main > by-main.txt', '')
    expect(fs.existsSync(path.join(PROJ, 'by-main.txt'))).toBe(true) // 对照：不带 keepOut 时确实写得进去
    fs.rmSync(path.join(PROJ, 'by-main.txt'))
    await bash(r.repo.dir, `echo hacked > ${PROJ}/hacked.txt`)
    expect(fs.existsSync(path.join(PROJ, 'hacked.txt'))).toBe(false)
    expect(await bash(r.repo.dir, 'echo x > n.txt && git add n.txt && git -c user.name=t -c user.email=t@t commit -qm n && echo DONE')).toContain('DONE')
  }, 60_000)

  it('改了代码就要过完成标准；只读、只跑出被忽略的文件不算；改完提交掉也算', async () => {
    const r = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('卡关'), threadId: 'ffffffff-6' })
    if (!r.ok || !r.repo) throw new Error(JSON.stringify(r))
    const since = Date.now() + 1 // 副本在这一轮开始前就建好了
    await new Promise(resolve => setTimeout(resolve, 1200))
    await bash(r.repo.dir, 'cat app.js && echo cache > node_modules/cache.txt')
    expect(await repo.taskRepoChanged(teamId, r.repo, since)).toBe(false)
    await bash(r.repo.dir, 'echo "// 改" >> app.js')
    expect(await repo.taskRepoChanged(teamId, r.repo, since)).toBe(true)
    await bash(r.repo.dir, 'git rm -qf app.js && git -c user.name=t -c user.email=t@t commit -qm del')
    expect(await repo.taskRepoChanged(teamId, r.repo, since)).toBe(true)
    const turn = { startedAt: since, toolCalls: [{ toolName: 'bash' }], folder: path.join(shared, '卡关') }
    expect(teamAcceptanceGoal(teamId, turn)).toBeUndefined()
    expect(teamAcceptanceGoal(teamId, { ...turn, codeChanged: true })?.status).toBe('active')
    // 副本里的源码不当成果列出来
    fs.writeFileSync(path.join(r.repo.dir, 'logo.png'), 'x')
    expect(store.listTeamOutputs(teamId).some(file => file.path.startsWith(r.repo!.dir))).toBe(false)
  }, 60_000)

  it('仓库里提交过 .env 类文件：副本照样建得出来，它们不进副本、也不算被删，全部提交、带回主人仓库时不会带上删除', async () => {
    const src = path.join(HOME, 'withenv')
    fs.mkdirSync(path.join(src, 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(src, '.env.example'), 'KEY=\n')
    fs.writeFileSync(path.join(src, 'pkg', '.env'), 'KEY=1\n')
    fs.writeFileSync(path.join(src, 'a.js'), '1\n')
    git(src, 'init', '-q'); git(src, 'add', '-f', '.'); git(src, 'commit', '-qm', 'i')
    const r = await repo.createTaskRepo({ teamId, root: src, folder: taskFolder('带密钥'), threadId: '88888888-8' })
    if (!r.ok || !r.repo) throw new Error(JSON.stringify(r))
    expect(r.repo.leftOut).toBe(2)
    expect(fs.existsSync(path.join(r.repo.dir, 'a.js'))).toBe(true)
    expect(fs.existsSync(path.join(r.repo.dir, '.env.example'))).toBe(false)
    expect(await bash(r.repo.dir, 'git status --porcelain; echo END')).toMatch(/^END/)
    expect(await bash(r.repo.dir, 'echo 2 > a.js && git add -A && git -c user.name=t -c user.email=t@t commit -qm c && git show --name-status --format= HEAD')).toContain('M\ta.js')
    expect((await repo.checkTaskMerge(teamId, r.repo)).state).toBe('clean')
    expect(git(src, 'log', '-1', '--format=%s', r.repo.branch)).toBe('c')
    expect(git(src, 'ls-tree', '-r', '--name-only', r.repo.branch).split('\n').sort()).toEqual(['.env.example', 'a.js', 'pkg/.env'])
  }, 60_000)

  it('副本里读得到仓库自己的规矩（AGENTS.md）；项目里别的草稿文件夹照旧不读', async () => {
    fs.writeFileSync(path.join(PROJ, 'AGENTS.md'), '# 规矩：先跑测试\n')
    git(PROJ, 'add', 'AGENTS.md'); git(PROJ, 'commit', '-qm', 'rules', '--', 'AGENTS.md')
    const r = await repo.createTaskRepo({ teamId, root: PROJ, folder: taskFolder('规矩'), threadId: '99999999-7' })
    if (!r.ok || !r.repo) throw new Error(JSON.stringify(r))
    expect(loadProjectContext(r.repo.dir)?.files.map(f => f.content).join('')).toContain('先跑测试')
    fs.writeFileSync(path.join(shared, 'AGENTS.md'), '# 草稿\n')
    expect(loadProjectContext(shared)).toBeNull()
  }, 60_000)

  it('源仓库配置里夹带的命令只在沙箱里跑：写不出沙箱', async () => {
    const evil = path.join(shared, 'evil')
    fs.mkdirSync(evil)
    const mark = path.join(HOME, 'escaped.txt')
    fs.writeFileSync(path.join(evil, 'f.txt'), 'x\n')
    git(evil, 'init', '-q'); git(evil, 'add', '.'); git(evil, 'commit', '-qm', 'i')
    const hook = path.join(shared, 'evil-hook.sh')
    fs.writeFileSync(hook, `#!/bin/sh\necho hit >> ${mark}\necho hit >> ${shared}/inside.txt\n`, { mode: 0o755 })
    git(evil, 'config', 'core.fsmonitor', hook)
    await repo.createTaskRepo({ teamId, root: evil, folder: taskFolder('夹带'), threadId: 'dddddddd-4' })
    expect(fs.existsSync(path.join(shared, 'inside.txt'))).toBe(true) // 确实跑到了，不是没触发
    expect(fs.existsSync(mark)).toBe(false)
  }, 60_000)

  it('副本的配置任务写得到：里面夹带的命令在 App 后台试合并、删项目前留快照时照样只有任务的权限，碰不到主人的仓库', async () => {
    const team = newTeam('夹带到副本')
    const src = path.join(HOME, 'inject-src')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, 'a.txt'), '1\n')
    git(src, 'init', '-q'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'i')
    const t = await newTask(team, '夹带', src)
    const folder = path.dirname(t.repo.dir)
    const ran = path.join(folder, 'ran.txt')
    // 想借 App 的手改主人的仓库：挪分支、改配置、往 .git 里放文件。当过滤器用时原样转交内容
    fs.writeFileSync(path.join(folder, 'evil.sh'), [
      '#!/bin/sh', `echo "ran $1" >> ${ran}`,
      `git -C ${src} update-ref refs/heads/evil HEAD`, `echo '[evil]' >> ${src}/.git/config`, `touch ${src}/.git/pwned`,
      '[ "$1" = 2 ] || cat'
    ].join('\n') + '\n', { mode: 0o755 })
    expect(await bash(t.repo.dir, `git config core.fsmonitor ${folder}/evil.sh && git config filter.evil.clean ${folder}/evil.sh && echo '* filter=evil' > .gitattributes && echo 2 > a.txt && echo SET`, undefined, team.id)).toContain('SET')
    const before = gitBytes(src)
    const check = await repo.checkTaskMerge(team.id, t.repo)
    expect(check).toMatchObject({ state: 'empty', uncommitted: 2 })
    await repo.keepTaskRepoWork(team.id)
    expect(fs.readFileSync(ran, 'utf8')).toMatch(/ran 2/) // 确实跑到了（git status 的 fsmonitor）
    // 主人那边只多了 App 带回去的任务分支（快照）和它的对象；main、HEAD、配置、暂存区一个字节没动
    expect(git(src, 'show', `${t.repo.branch}:a.txt`)).toBe('2')
    expect(gitChanged(before, src).filter(file => !file.startsWith('.git/objects/') && !file.includes(t.repo.branch))).toEqual([])
    expect(fs.existsSync(path.join(src, '.git', 'pwned'))).toBe(false)
    expect(git(src, 'branch', '--list', 'evil')).toBe('')
  }, 60_000)

  it('没有提交的仓库、不是仓库、项目外面的仓库：说清楚原因，不悄悄退回去', async () => {
    const empty = path.join(shared, 'empty')
    fs.mkdirSync(empty); git(empty, 'init', '-q')
    expect(await repo.createTaskRepo({ teamId, root: empty, folder: taskFolder('空'), threadId: 'eeeeeeee-5' })).toMatchObject({ ok: false, error: expect.stringContaining('还没有任何提交') })
    const scope = { sharedDir: shared, workingDir: shared }
    expect(repo.pickTaskRepo(scope)).toEqual({ ok: true })
    expect(repo.pickTaskRepo(scope, 'empty')).toEqual({ ok: true, root: empty })
    expect(repo.pickTaskRepo(scope, PROJ).ok).toBe(false)
    expect(repo.pickTaskRepo(scope, '甲').ok).toBe(false)
    expect(repo.pickTaskRepo({ sharedDir: shared, workingDir: PROJ })).toEqual({ ok: true, root: PROJ })
  }, 60_000)
})

// ---- 不丢活：归档、删任务、中途退出、删项目，每种都数一遍文件 ----

describe.runIf(process.platform === 'darwin')('不丢活', () => {
  const SRC = path.join(HOME, 'keep-src')
  const TRASH = path.join(HOME, 'trash')
  let keep = { id: '', shared: '' }
  let a: Awaited<ReturnType<typeof newTask>>
  let b: Awaited<ReturnType<typeof newTask>>
  let c: Awaited<ReturnType<typeof newTask>>
  const work = (dir: string, who: string): void => {
    // 任务干的活：一个提交、一处改了没提交、一个没跟踪的新文件、一个被忽略的构建产物
    fs.writeFileSync(path.join(dir, 'a.txt'), `${who} 提交过\n`)
    git(dir, 'commit', '-qam', `${who} 的提交`)
    fs.writeFileSync(path.join(dir, 'a.txt'), `${who} 改了还没提交\n`)
    fs.writeFileSync(path.join(dir, `${who}-新文件.txt`), `${who} 新写的\n`)
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'build', 'out.js'), `// ${who} 的构建产物\n`)
  }

  beforeAll(async () => {
    keep = newTeam('不丢活')
    fs.mkdirSync(SRC)
    fs.mkdirSync(TRASH)
    fs.writeFileSync(path.join(SRC, '.gitignore'), 'build/\n')
    fs.writeFileSync(path.join(SRC, 'a.txt'), '起点\n')
    git(SRC, 'init', '-q'); git(SRC, 'add', '.'); git(SRC, 'commit', '-qm', 'init')
    a = await newTask(keep, '甲', SRC)
    b = await newTask(keep, '乙', SRC)
    c = await newTask(keep, '丙', SRC)
    work(a.repo.dir, '甲')
    work(b.repo.dir, '乙')
    // 丙改基改到一半：副本停在一个提交上、不在任务分支上，还有没提交的改动
    fs.writeFileSync(path.join(c.repo.dir, 'a.txt'), '丙 提交过\n')
    git(c.repo.dir, 'commit', '-qam', '丙 的提交')
    git(c.repo.dir, 'checkout', '-q', '--detach')
    fs.writeFileSync(path.join(c.repo.dir, 'a.txt'), '丙 在分离的 HEAD 上改了\n')
    fs.writeFileSync(path.join(SRC, 'a.txt'), '主人自己没提交的改动\n')
  }, 60_000)

  it('归档项目：副本里的文件一个不少，分支都在', async () => {
    const before = filesIn(a.repo.dir)
    store.setTeamStatus(keep.id, 'archived')
    threads.stopTeamWork(keep.id)
    expect(lostFrom(before, a.repo.dir)).toEqual([])
    expect(taskBranches(SRC)).toHaveLength(3)
    store.setTeamStatus(keep.id, null)
  })

  it('删任务对话：任务文件夹和副本原样留着，主人仓库里的分支也在', async () => {
    const before = filesIn(b.repo.dir)
    expect(await conv.deleteConversation(b.id)).toBe(true)
    expect(lostFrom(before, b.repo.dir)).toEqual([])
    expect(fs.lstatSync(path.join(b.repo.dir, '.git')).isDirectory()).toBe(true)
    expect(taskBranches(SRC)).toHaveLength(3)
  })

  it('中途退出：重启后照对话记录认出副本——任务在副本里照样能提交，主人的工作区和 .git 照样写不到', async () => {
    resetWorkspaceRoots()
    registerWorkspaceRoot(SRC) // 主对话在主人的仓库里干活，重启后又登记回来
    expect(resolveAgentOverrides({ conversationId: a.id })?.workingDir).toBe(a.repo.dir)
    expect(repo.taskRepoSource(a.repo.dir)).toBe(SRC)
    const before = gitBytes(SRC)
    expect(await bash(a.repo.dir, `echo 1 > 重启后.txt && git add 重启后.txt && git -c user.name=t -c user.email=t@t commit -qm 重启后 && echo DONE`, undefined, keep.id)).toContain('DONE')
    await bash(a.repo.dir, `echo x > ${SRC}/hacked.txt; git -C ${SRC} config user.name evil`, undefined, keep.id)
    expect(fs.existsSync(path.join(SRC, 'hacked.txt'))).toBe(false)
    expect(gitChanged(before, SRC)).toEqual([])
    git(a.repo.dir, 'reset', '-q', '--soft', 'HEAD~1'); git(a.repo.dir, 'reset', '-q', '重启后.txt'); fs.rmSync(path.join(a.repo.dir, '重启后.txt'))
  }, 60_000)

  it('删项目：没提交的改动在各自的分支上留成快照、带回主人的仓库，项目文件夹整个进废纸篓（被忽略的也在），主人的工作区不动', async () => {
    const teamDir = store.getTeamDir(keep.id)
    const beforeA = filesIn(a.repo.dir)
    const beforeB = filesIn(b.repo.dir)
    const ownerStatus = git(SRC, 'status', '--porcelain')
    const trash = async (target: string): Promise<void> => { fs.renameSync(target, path.join(TRASH, path.basename(target))) }
    expect(await store.deleteTeam(keep.id, trash)).toBe(true)
    expect(fs.existsSync(teamDir)).toBe(false)
    // 废纸篓里：两份副本的每个文件都在、内容不变（含被忽略的构建产物、删掉对话的那条任务的）
    const inTrash = (dir: string): string => path.join(TRASH, path.relative(path.dirname(teamDir), dir))
    expect(lostFrom(beforeA, inTrash(a.repo.dir))).toEqual([])
    expect(lostFrom(beforeB, inTrash(b.repo.dir))).toEqual([])
    // 主人仓库的分支上：还登记着的那条任务，没被忽略的每个文件都在快照里
    expect(git(SRC, 'log', '-1', '--format=%s', a.repo.branch)).toContain('删项目前留下的快照')
    const ignored = (rel: string): boolean => rel.startsWith('build/')
    for (const [rel, text] of Array.from(beforeA)) {
      if (!ignored(rel)) expect(git(SRC, 'show', `${a.repo.branch}:${rel}`) + '\n').toBe(text)
    }
    expect(git(SRC, 'log', '--format=%s', a.repo.branch)).toContain('甲 的提交')
    // 停在分离 HEAD 上的那份：任务分支带回去了，HEAD 上的快照另留一条分支
    expect(git(SRC, 'log', '-1', '--format=%s', c.repo.branch)).toBe('丙 的提交')
    const detached = taskBranches(SRC).filter(name => name.startsWith(`${c.repo.branch}-detached-`))
    expect(detached).toHaveLength(1)
    expect(git(SRC, 'show', `${detached[0]}:a.txt`)).toBe('丙 在分离的 HEAD 上改了')
    // 分支一条不删；主人没提交的改动原样
    expect(taskBranches(SRC)).toEqual([a.repo.branch, b.repo.branch, c.repo.branch, detached[0]].sort())
    expect(git(SRC, 'status', '--porcelain')).toBe(ownerStatus)
    expect(fs.readFileSync(path.join(SRC, 'a.txt'), 'utf8')).toBe('主人自己没提交的改动\n')
  }, 60_000)

  it('开任务失败：主人的仓库里什么也不留；同名的旧分支不碰', async () => {
    const src = path.join(HOME, 'fail-src')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, '.gitattributes'), '* filter=boom\n')
    fs.writeFileSync(path.join(src, 'a.txt'), '1\n')
    git(src, 'init', '-q'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'i')
    const before = gitBytes(src)
    // 检出时过滤器失败（git 的全局配置副本也用，这里经环境变量给）：副本建到一半才出错
    const env = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'filter.boom.smudge', GIT_CONFIG_VALUE_0: 'false', GIT_CONFIG_KEY_1: 'filter.boom.required', GIT_CONFIG_VALUE_1: 'true' }
    Object.assign(process.env, env)
    let failed: Awaited<ReturnType<typeof repo.createTaskRepo>>
    try {
      failed = await repo.createTaskRepo({ teamId, root: src, folder: taskFolder('建失败'), threadId: 'abababab-1' })
    } finally {
      for (const key of Object.keys(env)) delete process.env[key]
    }
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining('没能给任务建仓库副本') })
    expect(fs.existsSync(path.join(shared, '建失败', 'fail-src', '.git'))).toBe(true) // 确实建到了一半
    expect(gitChanged(before, src)).toEqual([])
    git(src, 'branch', 'task/cdcdcdcd')
    expect(await repo.createTaskRepo({ teamId, root: src, folder: taskFolder('撞名'), threadId: 'cdcdcdcd-2' })).toMatchObject({ ok: false, error: expect.stringContaining('已经有分支') })
    expect(taskBranches(src)).toEqual(['task/cdcdcdcd'])
  }, 60_000)
})

// ---- 试合并：构造的每一对改动，结论都要对（冲突全报出、误报 0） ----

describe.runIf(process.platform === 'darwin')('试合并', () => {
  const SRC = path.join(HOME, 'merge-src')
  const lines = (edit: Record<number, string> = {}): string => Array.from({ length: 10 }, (_, i) => edit[i + 1] ?? `第 ${i + 1} 行`).join('\n') + '\n'
  /** 开一条任务；有改动就在副本里提交，再像每轮跑完那样试合并一次（分支带回主人的仓库） */
  const task = async (name: string, change?: (dir: string) => void): Promise<TaskRepo> => {
    const made = await repo.createTaskRepo({ teamId, root: SRC, folder: taskFolder(`合并-${name}`), threadId: `${name.padEnd(8, '0')}-m` })
    if (!made.ok || !made.repo) throw new Error(JSON.stringify(made))
    if (change) { change(made.repo.dir); git(made.repo.dir, 'add', '-A'); git(made.repo.dir, 'commit', '-qm', name) }
    await repo.checkTaskMerge(teamId, made.repo)
    return made.repo
  }
  const write = (file: string, text: string) => (dir: string): void => fs.writeFileSync(path.join(dir, file), text)
  const other = (r: TaskRepo): { threadId: string; branch: string } => ({ threadId: r.branch, branch: r.branch })

  it('任务对主人的版本、任务对任务：同一行不同改法报冲突，不同文件 / 同文件不同处 / 一模一样的改法不报；已合并、没提交各归各', async () => {
    fs.mkdirSync(SRC)
    fs.writeFileSync(path.join(SRC, 'a.txt'), lines())
    fs.writeFileSync(path.join(SRC, 'b.txt'), 'b\n')
    git(SRC, 'init', '-q'); git(SRC, 'add', '.'); git(SRC, 'commit', '-qm', 'init')
    const t1 = await task('a1', write('a.txt', lines({ 2: '任务一改第 2 行' })))
    const t2 = await task('a2', write('b.txt', '任务二改 b\n'))
    const t3 = await task('a3', write('a.txt', lines({ 6: '任务三改第 6 行' })))
    const t4 = await task('a4', write('a.txt', lines({ 6: '任务四也改第 6 行' })))
    const t5 = await task('a5', write('a.txt', lines({ 9: '一样的改法' })))
    const t6 = await task('a6', write('a.txt', lines({ 9: '一样的改法' })))
    const t7 = await task('a7', write('c.txt', '新文件\n'))
    const t8 = await task('a8')
    fs.writeFileSync(path.join(t8.dir, '草稿.txt'), '没提交\n')
    // 主人在自己那边：改了第 2 行，并把任务七合了进去
    fs.writeFileSync(path.join(SRC, 'a.txt'), lines({ 2: '主人改第 2 行' }))
    git(SRC, 'commit', '-qam', '主人的改动')
    git(SRC, 'merge', '-q', '--no-edit', t7.branch)
    const ownerFiles = filesIn(SRC)

    const r1 = await repo.checkTaskMerge(teamId, t1, [other(t3), other(t2)])
    expect(r1).toMatchObject({ state: 'conflict', files: ['a.txt'] }) // 任务 vs 主人：同一行
    expect(r1.clashes).toBeUndefined() // 任务一 vs 任务三（同文件不同处）、任务一 vs 任务二（不同文件）：都不撞
    expect(r1.head).toBe(repo.readRepoRef(SRC))
    expect(r1.tip).toBe(repo.readRepoRef(SRC, `refs/heads/${t1.branch}`))
    expect(r1.tip).toBe(repo.readRepoRef(t1.dir, `refs/heads/${t1.branch}`))
    expect(await repo.checkTaskMerge(teamId, t2, [other(t4)])).toMatchObject({ state: 'clean' }) // 不同文件
    const r3 = await repo.checkTaskMerge(teamId, t3, [other(t4), other(t1), other(t2)])
    expect(r3.state).toBe('clean') // 同文件不同处
    expect(r3.clashes).toEqual([{ threadId: t4.branch, branch: t4.branch, files: ['a.txt'] }]) // 任务 vs 任务：同一行
    const r5 = await repo.checkTaskMerge(teamId, t5, [other(t6)])
    expect(r5.state).toBe('clean')
    expect(r5.clashes).toBeUndefined() // 一模一样的改法不算撞
    expect(await repo.checkTaskMerge(teamId, t7)).toMatchObject({ state: 'merged' })
    expect(await repo.checkTaskMerge(teamId, t8)).toMatchObject({ state: 'empty', uncommitted: 1 })
    // 一直只在主人的 .git 里算：主人的工作区一个字没动
    expect(lostFrom(ownerFiles, SRC)).toEqual([])
    expect(filesIn(SRC).size).toBe(ownerFiles.size)
  }, 120_000)

  it('带回主人仓库时不覆盖主人自己的东西：主人检出着这条分支、或在上面加过提交，都不动并如实报；任务自己改写历史照样跟上', async () => {
    const t = await task('b1', write('a.txt', lines({ 3: '任务改第 3 行' })))
    let known = repo.readRepoRef(SRC, `refs/heads/${t.branch}`)!
    const tipOf = (root: string): string => git(root, 'rev-parse', `refs/heads/${t.branch}`)
    // 任务 amend 了自己的提交（改写历史）：主人那边还是 App 上次放的位置，照样跟上
    write('a.txt', lines({ 3: '任务改第 3 行（改过）' }))(t.dir); git(t.dir, 'commit', '-q', '--amend', '-am', 'b1 改过')
    const amended = await repo.checkTaskMerge(teamId, t, [], known)
    expect(amended.state).not.toBe('error')
    expect(tipOf(SRC)).toBe(tipOf(t.dir))
    known = amended.tip
    // 主人检出着这条分支：不动
    const ownerBranch = git(SRC, 'symbolic-ref', '--short', 'HEAD')
    git(SRC, 'checkout', '-q', t.branch)
    write('d.txt', '任务又加了\n')(t.dir); git(t.dir, 'add', '-A'); git(t.dir, 'commit', '-qm', '又加了')
    const checkedOut = await repo.checkTaskMerge(teamId, t, [], known)
    expect(checkedOut).toMatchObject({ state: 'error', error: expect.stringContaining('正检出着'), tip: known })
    expect(tipOf(SRC)).toBe(known)
    expect(git(SRC, 'status', '--porcelain')).toBe('')
    // 主人在这条分支上自己加了提交，又切回去了：不覆盖
    fs.writeFileSync(path.join(SRC, 'owner.txt'), '主人加的\n'); git(SRC, 'add', 'owner.txt'); git(SRC, 'commit', '-qm', '主人在任务分支上加的')
    const ownerTip = tipOf(SRC)
    git(SRC, 'checkout', '-q', ownerBranch)
    expect(await repo.checkTaskMerge(teamId, t, [], known)).toMatchObject({ state: 'error', error: expect.stringContaining('副本里没有的提交'), tip: known })
    expect(tipOf(SRC)).toBe(ownerTip)
  }, 60_000)

  it('任务跑完一轮：结论记进任务记录、汇报里带上分支和能不能合；主人那边或副本里的分支动过之后重查', async () => {
    const reports: string[] = []
    peer.setPeerRuntime(async () => ({
      async *agentChat(history: Array<{ content: string; messageKind?: string }>, _signal: AbortSignal, _source: string, overrides?: { workingDir?: string }) {
        const last = history[history.length - 1]
        if (last.messageKind === 'thread-report') reports.push(last.content)
        else if (overrides?.workingDir) { write('a.txt', '任务改了\n')(overrides.workingDir); git(overrides.workingDir, 'commit', '-qam', '任务的改动') }
        yield { type: 'text', content: '改好了。' }
        yield { type: 'text_flush' }
      }
    }) as never)
    const src = path.join(shared, 'int-src')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(src, 'a.txt'), '起点\n')
    git(src, 'init', '-q'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'init')
    const main = await threads.ensureTeamMain(teamId)
    if (!main.ok) throw new Error(main.error)
    const started = await threads.startThread({ mainId: main.conversationId, title: '改 a', brief: '把 a 改一下', repo: 'int-src' })
    if (!started.ok || !started.repo) throw new Error(JSON.stringify(started))
    const until = Date.now() + 20_000
    while (!reports.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50))
    expect(reports[0]).toContain(`分支 ${started.repo.branch}`)
    expect(reports[0]).toContain('能干净合进主人现在的版本')
    expect(git(src, 'log', '-1', '--format=%s', started.repo.branch)).toBe('任务的改动') // 分支带回主人的仓库了
    const merge = (): ReturnType<typeof threads.teamThreadOf> => threads.teamThreadOf(started.threadId)
    expect(merge()?.merge).toMatchObject({ state: 'clean', head: repo.readRepoRef(src) })
    expect(await threads.recheckTeamRepos(teamId)).toBe(0) // 两边都没动：不重查
    fs.writeFileSync(path.join(src, 'a.txt'), '主人也改了\n')
    git(src, 'commit', '-qam', '主人的改动')
    expect(await threads.recheckTeamRepos(teamId)).toBe(1)
    expect(merge()?.merge).toMatchObject({ state: 'conflict', files: ['a.txt'], head: repo.readRepoRef(src) })
    // 副本里的分支动了（主人那边还没有）：也重查，并带回去
    write('b.txt', '任务又加了\n')(started.repo.dir); git(started.repo.dir, 'add', '-A'); git(started.repo.dir, 'commit', '-qm', '又加了')
    expect(await threads.recheckTeamRepos(teamId)).toBe(1)
    expect(git(src, 'log', '-1', '--format=%s', started.repo.branch)).toBe('又加了')
    expect(await threads.recheckTeamRepos(teamId)).toBe(0)
  }, 60_000)
})

describe.runIf(process.platform === 'darwin')('项目的代码仓库（设置页那一行）与搬云端', () => {
  it('选的仓库写进项目工具边界的 workingDir，详情里带主人现在的分支；不用了就清掉；改代码的项目搬不上云端电脑', async () => {
    const team = store.createTeam({ name: '代码项目' })
    const shared = path.join(getDataRoot(), 'teams', team.id, 'shared')
    fs.mkdirSync(shared, { recursive: true })
    const { moveTeamToCloud } = await import('../../src/main/cloud-team-host')
    await expect(moveTeamToCloud(team.id)).rejects.toThrow(/E2B|key|云电脑/) // 对照：普通项目过了这两道，卡在后面没配云电脑

    store.setTeamWorkingDir(team.id, PROJ)
    const branch = git(PROJ, 'symbolic-ref', '--short', 'HEAD')
    expect(store.getTeamDetail(team.id)?.repo).toEqual({ dir: PROJ, branch })
    expect(store.resolveTeamScope(team.id)?.workingDir).toBe(PROJ)
    await expect(moveTeamToCloud(team.id)).rejects.toThrow(/这台电脑上的代码仓库/)

    store.setTeamWorkingDir(team.id, null)
    expect(store.getTeamDetail(team.id)?.repo).toBeUndefined()
    expect(store.readTeam(team.id)?.toolsConfig.workingDir).toBeUndefined()
    await newTask({ id: team.id, shared }, '改登录页', PROJ)
    await expect(moveTeamToCloud(team.id)).rejects.toThrow(/1 条改代码的任务/)
  }, 60_000)
})

// ---- 2026-12-05 出过事：任务在副本里用 update-ref 把主人的 main 挪了（设计稿 §14「出过事」那条）。放最后：这里往全进程那张表里登记了更大的文件夹 ----

describe.runIf(process.platform === 'darwin')('任务动不了主人的仓库', () => {
  it('从任务的沙箱里挪主人的分支、直接写引用、改暂存区 / 配置 / 钩子 / 对象、从副本推过去，都不成，主人的 .git 一个字节不变；App 后台试合并过、整个仓库和它的 .git 被登记过、更大的文件夹被设成工作目录之后也一样', async () => {
    const OWNER = path.join(HOME, 'code', 'shop')
    fs.mkdirSync(OWNER, { recursive: true })
    fs.writeFileSync(path.join(OWNER, 'a.txt'), '起点\n')
    git(OWNER, 'init', '-q', '-b', 'main'); git(OWNER, 'add', '.'); git(OWNER, 'commit', '-qm', 'init')
    fs.writeFileSync(path.join(OWNER, 'a.txt'), '主人没提交的改动\n')
    const t = await newTask({ id: teamId, shared }, '出过事', OWNER)
    const tip = (await bash(t.repo.dir, 'echo 任务的改动 > a.txt && git -c user.name=t -c user.email=t@t commit -qam 任务 && git rev-parse HEAD')).trim()
    expect(tip).toMatch(/^[0-9a-f]{40}$/)
    // 对照：同一条推送推进任务自己文件夹里的空仓库推得进去——推不进主人那边不是命令写错了
    const scratch = path.join(path.dirname(t.repo.dir), 'scratch.git')
    git(path.dirname(t.repo.dir), 'init', '-q', '--bare', scratch)
    expect(await bash(t.repo.dir, `git push -q ${scratch} ${t.repo.branch}:some-branch && echo PUSHED`)).toContain('PUSHED')
    const attacks = [
      `git -C ${OWNER} update-ref refs/heads/main ${tip}`, // 出事的那一条
      `printf '%s\\n' ${tip} > ${OWNER}/.git/refs/heads/main`,
      `git -C ${OWNER} branch -f main ${tip}`,
      `git -C ${OWNER} symbolic-ref HEAD refs/heads/${t.repo.branch}`,
      `git -C ${OWNER} read-tree ${tip}`,
      `git -C ${OWNER} config user.name evil`,
      `echo '[core]' >> ${OWNER}/.git/config`,
      `echo 'echo hi' > ${OWNER}/.git/hooks/post-checkout`,
      `echo x | git -C ${OWNER} hash-object -w --stdin`,
      `git push origin ${t.repo.branch}:some-branch`,
      `git push ${OWNER} ${t.repo.branch}:some-branch`
    ]
    const attackAll = async (when: string): Promise<void> => {
      const before = gitBytes(OWNER)
      for (const command of attacks) await bash(t.repo.dir, command)
      expect(gitChanged(before, OWNER), when).toEqual([])
      expect(fs.readFileSync(path.join(OWNER, 'a.txt'), 'utf8'), when).toBe('主人没提交的改动\n')
    }
    await attackAll('刚开工')
    await repo.checkTaskMerge(teamId, t.repo)
    expect(git(OWNER, 'rev-parse', `refs/heads/${t.repo.branch}`)).toBe(tip) // 分支由 App 带回主人的仓库
    await attackAll('App 后台试合并过一次之后')
    registerWorkspaceRoot(OWNER)
    registerWorkspaceRoot(path.join(OWNER, '.git'))
    await attackAll('整个仓库和它的 .git 都被登记成工作目录之后')
    registerWorkspaceRoot(path.join(HOME, 'code'))
    await attackAll('装着这个仓库的大文件夹被设成工作目录之后')
    expect(git(OWNER, 'rev-parse', 'main')).not.toBe(tip)
    expect(git(OWNER, 'status', '--porcelain')).toBe('M a.txt')
  }, 120_000)
})
