/**
 * 项目任务改代码仓库时，给这条任务建一份自己的仓库副本，放在它的任务文件夹里，只有一条分支 task/<任务 id 前 8 位>：
 * 同时在跑的几条任务、主人自己的工作区，三边的文件互不覆盖。对照头部产品的做法见 docs/claude/team-collaboration-design.md §14。
 *
 * 副本是独立的仓库（git clone --shared，有自己真的 .git），不是 git worktree。worktree 的提交和分支都存在主人的 .git 里，
 * 任务的沙箱就得写得到主人整个 .git——2026-12-05 任务就用 update-ref 把主人的 main 挪了（§14「出过事」）。现在任务的沙箱写不到主人的 .git
 * （SandboxTenant.keepOut），任务分支每轮跑完由 App 带回主人的仓库（bringBranchHome），主人和主对话在那边照样看得到 task/xxx，试合并照样在那边算。
 *
 * 安全：仓库的 .git/config 能让 git 顺带执行命令（core.fsmonitor、过滤器、钩子），所以这里的每条 git 都在这个项目的沙箱里跑，主进程自己不跑。
 * 副本的配置任务写得到：在副本里跑的 git 一律用任务自己的那个沙箱（copyEnv），夹带的命令顶多做到任务本来就能做的事；
 * 写得到主人 .git 的只有 ownerEnv 那几条，它们从不在副本里跑。沙箱没起来（Windows 一直如此）就不建副本，行为和以前一样。
 */
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'fs'
import os from 'os'
import path from 'path'
import { listConversations } from './conversation-service'
import { OpenPipalNodeExecutionEnv } from './openpipal-execution-env'
import { assessWorkspaceRoot } from './pi-security'
import { isSandboxed } from './sandbox-manager'
import type { TaskMergeCheck } from '../shared/team-thread'

/** 记在任务记录里的那份：源仓库、副本在哪、哪条分支、从哪个提交开始、有几个 dotenv 类文件没放进副本 */
export interface TaskRepo { root: string; dir: string; branch: string; base: string; leftOut?: number }

const TIMEOUT_SECONDS = 180
const DOTENV_PATHSPECS = "':(icase,glob)**/.env*' ':(icase,glob)**/.env*/**'"
const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
const sha = (value: string | undefined): string | undefined => value && /^[0-9a-f]{40,64}$/.test(value) ? value : undefined

/** 一个普通仓库的根（.git 是真目录）。.git 是文件（别人的 worktree / 子模块）或符号链接的不算：真正的库在别处，放行不了 */
export function isPlainRepo(dir: string): boolean {
  try { return lstatSync(path.join(dir, '.git')).isDirectory() } catch { return false }
}

const sources = new Map<string, string>()
/** 记下这份副本是哪个仓库的：任务（和它请的帮手）的沙箱据此写不到主人的仓库。进程里的表，每次任务开跑都再记一次（agent-overrides） */
export function rememberTaskRepo(repo: { root: string; dir: string }): void {
  sources.set(repo.dir, repo.root)
}
/** 在仓库副本里干活时，主人的仓库是哪个文件夹（沙箱据此不让这条任务写它，.git 在内） */
export const taskRepoSource = (workingDir: string): string | undefined => sources.get(workingDir)

/** 在副本里跑 git：和任务自己的命令同一个沙箱，主人的仓库（工作区和 .git）写不到 */
const copyEnv = (teamId: string, cwd: string, root: string): OpenPipalNodeExecutionEnv =>
  new OpenPipalNodeExecutionEnv(cwd, {}, undefined, 'bash', { teamId, keepOut: root })
/** 在主人的仓库里跑 git：只有这里写得到主人的 .git（只放这一条命令，不进全进程那张工作根表），主人的工作区照样写不到。从不在副本里跑 */
const ownerEnv = (teamId: string, root: string): OpenPipalNodeExecutionEnv =>
  new OpenPipalNodeExecutionEnv(root, {}, undefined, 'bash', { teamId, keepOut: root, ownerGit: true })
const failure = (result: Awaited<ReturnType<OpenPipalNodeExecutionEnv['exec']>>): string =>
  (result.ok ? (result.value.stderr || result.value.stdout || `退出码 ${result.value.exitCode}`) : result.error.message).trim().slice(0, 400)

/**
 * 这条任务该用哪个仓库：开任务时点名的（只认项目共享文件夹里的、或项目自己的工作目录）→ 项目的工作目录恰好是个仓库 → 没有。
 */
export function pickTaskRepo(scope: { sharedDir: string; workingDir: string }, wanted?: string): { ok: true; root?: string } | { ok: false; error: string } {
  const named = wanted?.trim()
  if (!named) return { ok: true, ...(scope.workingDir !== scope.sharedDir && isPlainRepo(scope.workingDir) ? { root: scope.workingDir } : {}) }
  const real = (dir: string): string => { try { return realpathSync(dir) } catch { return path.resolve(dir) } }
  const root = real(path.resolve(scope.sharedDir, named))
  const within = (base: string): boolean => root === real(base) || root.startsWith(real(base) + path.sep)
  if (!within(scope.sharedDir) && !within(scope.workingDir)) return { ok: false, error: `repo 只能是项目共享文件夹里的仓库，或项目的工作目录：${named}` }
  if (!isPlainRepo(root)) return { ok: false, error: `${named} 不是一个 git 仓库的根文件夹` }
  return { ok: true, root }
}

export async function createTaskRepo(options: { teamId: string; root: string; folder: string; threadId: string }): Promise<
  { ok: true; repo?: TaskRepo; uncommitted?: number } | { ok: false; error: string }
> {
  if (!isSandboxed()) return { ok: true }
  const { root, folder, teamId } = options
  const verdict = assessWorkspaceRoot(root)
  if (!verdict.ok) return { ok: false, error: verdict.reason ?? '这个文件夹不能当代码仓库' }
  const dir = path.join(folder, path.basename(root))
  rememberTaskRepo({ root: verdict.resolved ?? root, dir })
  const branch = `task/${options.threadId.slice(0, 8)}`
  const ref = quote(`refs/heads/${branch}`)
  const git = `git -C ${quote(root)} -c core.hooksPath=/dev/null`
  const copyGit = `git -C ${quote(dir)} -c core.hooksPath=/dev/null`
  // 依赖：锁文件和主人那份一样，就用写时复制带过去（不占双份盘、主人那份不会被改）；复制不了就让任务自己装
  const copy = process.platform === 'darwin' ? 'cp -c -R' : 'cp -R --reflink=auto'
  const script = [
    'set -e',
    `base=$(${git} rev-parse --verify -q HEAD) || { echo NO_COMMIT; exit 3; }`,
    `if ${git} show-ref --verify -q ${ref}; then echo BRANCH_TAKEN; exit 4; fi`,
    // --shared：对象从主人的仓库借着读（.git/objects/info/alternates），不复制、也不硬链接——硬链接的文件从副本这头一写，主人那份跟着变。
    // 代价：主人那边 gc 掉的对象副本里也就没了。副本用到的主人的对象都挂在主人仓库的 task/xxx 上（开工时建在起点、每轮跑完带回去），
    // 要主人自己删了这条分支、再 gc --prune 才会出事
    `git clone -q --shared --no-checkout --origin origin -- ${quote(root)} ${quote(dir)} >&2`,
    // 副本里只留任务这一条本地分支：没有 main 可切可合，也没有指回主人仓库的 origin
    `${copyGit} symbolic-ref HEAD ${ref}`,
    `${copyGit} update-ref ${ref} "$base"`,
    `${copyGit} remote remove origin`,
    `for b in $(${copyGit} for-each-ref --format='%(refname:strip=2)' refs/heads/); do [ "$b" = ${quote(branch)} ] || ${copyGit} branch -q -D "$b"; done`,
    // 沙箱不许写 dotenv 这类文件（credential-paths.ts），照常检出会整个失败（拿本仓库试过）。所以它们不进副本、也不算被删：标成 skip-worktree
    `${copyGit} read-tree HEAD`,
    `${copyGit} ls-files -z -- ${DOTENV_PATHSPECS} | ${copyGit} update-index -z --skip-worktree --stdin`,
    `${copyGit} checkout-index -a -u >&2`,
    `echo "LEFT_OUT $(${copyGit} ls-files -- ${DOTENV_PATHSPECS} | wc -l)"`,
    `for lock in package-lock.json pnpm-lock.yaml yarn.lock bun.lock; do`,
    `  if [ -f ${quote(dir)}/$lock ] && [ -d ${quote(root)}/node_modules ] && cmp -s ${quote(root)}/$lock ${quote(dir)}/$lock; then`,
    // 分八路同时带：本仓库 59,654 个文件，一路 10.2 秒、八路 4.8 秒（2026-12-02 各量一次）
    `    mkdir ${quote(dir)}/node_modules; (cd ${quote(root)}/node_modules && ls -A | xargs -P 8 -I% ${copy} % ${quote(dir)}/node_modules/) 2>/dev/null || rm -rf ${quote(dir)}/node_modules; break`,
    '  fi',
    'done',
    `echo "BASE $base"`,
    `echo "DIRTY $(${git} --no-optional-locks status --porcelain | wc -l)"`
  ].join('\n')
  const result = await copyEnv(teamId, folder, root).exec(script, { timeout: TIMEOUT_SECONDS })
  const stdout = result.ok ? result.value.stdout : ''
  if (stdout.includes('NO_COMMIT')) return { ok: false, error: '仓库里还没有任何提交，建不了副本：先提交一次' }
  if (stdout.includes('BRANCH_TAKEN')) return { ok: false, error: `主人的仓库里已经有分支 ${branch}，没有动它` }
  const base = sha(stdout.match(/^BASE ([0-9a-f]+)$/m)?.[1])
  // 建到一半失败（含超时）：半份副本在任务文件夹里，调用方连文件夹一起删；主人的仓库这时还一点没动
  if (!result.ok || result.value.exitCode !== 0 || !base) return { ok: false, error: `没能给任务建仓库副本：${failure(result)}` }
  // 最后才在主人的仓库里建分支（主人和主对话从开工起就看得到它）：前面哪步失败，主人那边都什么也没留下
  const made = await ownerEnv(teamId, root).exec(`${git} branch -q --no-track ${quote(branch)} ${base}`, { timeout: 60 })
  if (!made.ok || made.value.exitCode !== 0) return { ok: false, error: `没能在主人的仓库里建分支 ${branch}：${failure(made)}` }
  const leftOut = Number(stdout.match(/^LEFT_OUT\s+(\d+)/m)?.[1] ?? 0)
  return { ok: true, repo: { root, dir, branch, base, ...(leftOut ? { leftOut } : {}) }, uncommitted: Number(stdout.match(/^DIRTY\s+(\d+)/m)?.[1] ?? 0) }
}

/**
 * 这一轮有没有改过代码（给完成标准卡关用）：和起点比有差别的文件里，有这一轮动过的；或者这一轮有新提交（删文件、提交后没再动的也算）。
 * 被忽略的文件（依赖、构建产物、测试缓存）不算，所以只跑测试不会被当成改了代码。查不出来按改过算：漏验比多验贵。
 */
export async function taskRepoChanged(teamId: string, repo: TaskRepo, sinceMs: number): Promise<boolean> {
  if (!isSandboxed()) return false
  const git = `git -C ${quote(repo.dir)} -c core.quotePath=false`
  const result = await copyEnv(teamId, repo.dir, repo.root).exec(
    `set -e\necho "HEAD $(${git} rev-parse HEAD) $(${git} log -1 --format=%ct)"\n${git} diff --name-only ${quote(repo.base)}\n${git} ls-files -o --exclude-standard`,
    { timeout: 60 }
  )
  if (!result.ok || result.value.exitCode !== 0) return true
  const [head = '', ...files] = result.value.stdout.trim().split('\n')
  const [, commit, committedAt] = head.split(' ')
  if (commit !== repo.base && Number(committedAt) * 1000 >= sinceMs - 1000) return true
  return files.filter(Boolean).some(file => { try { return statSync(path.join(repo.dir, file)).mtimeMs >= sinceMs } catch { return false } })
}

/** 引用现在指向哪个提交：只读 .git 里的纯文本（HEAD、refs、packed-refs），不跑 git。主人的仓库、副本都能读（副本的 .git 也是真目录）。读不出来返回 undefined */
export function readRepoRef(root: string, ref = 'HEAD'): string | undefined {
  const gitDir = path.join(root, '.git')
  for (let hops = 0; hops < 5; hops++) {
    let text: string | undefined
    try { text = readFileSync(path.join(gitDir, ref), 'utf8').trim() } catch {
      try { text = readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split('\n').find(line => line.endsWith(` ${ref}`))?.split(' ')[0] } catch { /* 没有 */ }
    }
    if (!text?.startsWith('ref: ')) return sha(text)
    ref = text.slice('ref: '.length)
  }
  return undefined
}

/**
 * 把副本里的任务分支带回主人的仓库。分两步、两个沙箱：
 * ① 在副本里（copyEnv）读出分支，把主人那边还没有的提交打成一个包（git bundle）；
 * ② 在主人的仓库里（ownerEnv）从这个包取对象，再挪 task/xxx 这一条分支。
 * 第②步写得到主人的 .git，但不在副本里跑任何 git、只读一个包文件，副本的配置和钩子碰不到它。不直接 `git fetch <副本>`：
 * 那样服务端的 upload-pack 是带着副本的配置在副本里跑的，git 自己的文档说它只是"尽量"安全、攻击面大（`git help git` 的 SECURITY 一节）。
 * 包里的对象照样过 index-pack 的校验（fetch.fsckObjects），和从网上任何一个仓库取东西是同一道关。
 *
 * 不覆盖主人自己的东西：主人检出着这条分支，不动（报错）；主人在这条分支上加过提交（它现在既不是 App 上次带过去的 known、也不是副本分支的祖先），不动（报错）。
 * 只有任务自己改写了历史（rebase、amend）才强挪。keepHead：副本的 HEAD 不在任务分支上时，另留一条 <分支>-detached-<提交> 指着它（删项目前用）。
 */
async function bringBranchHome(teamId: string, repo: TaskRepo, known: string, extra: { before?: string; keepHead?: boolean } = {}): Promise<
  { ok: true; tip: string; uncommitted: number } | { ok: false; error: string }
> {
  const ref = `refs/heads/${repo.branch}`
  const copyGit = `git -C ${quote(repo.dir)} -c core.hooksPath=/dev/null`
  const exclude = Array.from(new Set([repo.base, readRepoRef(repo.root), readRepoRef(repo.root, ref), sha(known)].filter((c): c is string => !!sha(c))))
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'openpipal-task-branch-'))
  const bundle = path.join(tmp, 'branch.bundle')
  try {
    const packed = await copyEnv(teamId, repo.dir, repo.root).exec([
      extra.before ?? '',
      `tip=$(${copyGit} rev-parse -q --verify ${quote(`${ref}^{commit}`)}) || { echo @@NO_BRANCH; exit 0; }`,
      'echo "@@TIP $tip"',
      `echo "@@DIRTY $(${copyGit} status --porcelain | wc -l)"`,
      extra.keepHead
        ? `loose=$(${copyGit} rev-parse -q --verify 'HEAD^{commit}'); [ "$(${copyGit} symbolic-ref -q HEAD)" = ${quote(ref)} ] && loose=; [ -z "$loose" ] || echo "@@LOOSE $loose"`
        : 'loose=',
      `not=; for c in ${exclude.join(' ')}; do ${copyGit} cat-file -e "$c^{commit}" 2>/dev/null && not="$not ^$c"; done`,
      // 主人那边已经都有（没有新提交）就不打包：git 不肯打空包
      `if [ -n "$(${copyGit} rev-list -n 1 $tip $loose $not --)" ]; then ${copyGit} bundle create -q ${quote(bundle)} ${quote(ref)} \${loose:+HEAD} $not >&2 && echo @@BUNDLE || echo @@BUNDLE_FAILED; fi`
    ].filter(Boolean).join('\n'), { timeout: 120 })
    if (!packed.ok || packed.value.exitCode !== 0) return { ok: false, error: `没能读出副本里的分支：${failure(packed)}` }
    const lines = packed.value.stdout.split('\n')
    const value = (key: string): string | undefined => lines.find(line => line.startsWith(`@@${key} `))?.slice(key.length + 3).trim()
    if (lines.includes('@@NO_BRANCH')) return { ok: false, error: `副本里没有分支 ${repo.branch} 了` }
    if (lines.includes('@@BUNDLE_FAILED')) return { ok: false, error: `没能把副本里的提交打包：${failure(packed)}` }
    const tip = sha(value('TIP'))
    if (!tip) return { ok: false, error: '副本里的分支读不出来' }
    const loose = sha(value('LOOSE'))
    const git = `git -C ${quote(repo.root)} -c core.hooksPath=/dev/null`
    const moved = await ownerEnv(teamId, repo.root).exec([
      lines.includes('@@BUNDLE')
        ? `${git} -c fetch.fsckObjects=true fetch -q --no-tags --no-write-fetch-head --no-recurse-submodules --no-auto-maintenance -- ${quote(bundle)} ${quote(ref)}${loose ? ' HEAD' : ''} >&2 || { echo @@FETCH_FAILED; exit 0; }`
        : '',
      `${git} cat-file -e ${quote(`${tip}^{commit}`)} || { echo @@NO_TIP; exit 0; }`,
      loose ? `${git} branch -q --no-track ${quote(`${repo.branch}-detached-${loose.slice(0, 7)}`)} ${loose} 2>/dev/null || true` : '',
      `cur=$(${git} rev-parse -q --verify ${quote(ref)})`,
      `[ "$cur" = ${tip} ] && { echo @@HOME; exit 0; }`,
      `${git} worktree list --porcelain | grep -qxF ${quote(`branch ${ref}`)} && { echo @@CHECKED_OUT; exit 0; }`,
      `[ -z "$cur" ] || [ "$cur" = ${quote(sha(known) ?? '')} ] || ${git} merge-base --is-ancestor "$cur" ${tip} || { echo @@OWNER_MOVED; exit 0; }`,
      `${git} branch -q -f --no-track ${quote(repo.branch)} ${tip} >&2 && echo @@HOME`
    ].filter(Boolean).join('\n'), { timeout: 120 })
    const out = moved.ok ? moved.value.stdout : ''
    if (out.includes('@@HOME')) return { ok: true, tip, uncommitted: Number(value('DIRTY') ?? 0) }
    if (out.includes('@@CHECKED_OUT')) return { ok: false, error: `主人的仓库里正检出着分支 ${repo.branch}，App 没有动它；切回别的分支后再带过去` }
    if (out.includes('@@OWNER_MOVED')) return { ok: false, error: `主人仓库里的分支 ${repo.branch} 上有副本里没有的提交（像是在主人那边改过），App 没有覆盖它` }
    return { ok: false, error: `没能把分支 ${repo.branch} 带回主人的仓库：${failure(moved)}` }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * 试合并：先把副本里的任务分支带回主人的仓库，再算它合进主人现在的 HEAD 会怎样（git merge-tree，不碰任何工作区）；
 * 再和 others（同一仓库下别的任务分支）两两试一次，第一条合进去之前就知道第二条会不会撞。
 * 只算提交过的，副本里没提交的改动另外数出来。查不成返回 state: 'error'，不抛。
 * known：App 上次带到主人仓库里的分支位置（任务记录里上次的 tip，没有就是起点）——分支不在这儿，说明是主人自己挪的，不覆盖。
 * 查不成时 tip 记的仍是 App 最后带过去的位置，下次还拿它比。
 */
export async function checkTaskMerge(teamId: string, repo: TaskRepo, others: Array<{ threadId: string; branch: string }> = [], known = repo.base): Promise<TaskMergeCheck> {
  const checkedAt = Date.now()
  let brought = known
  const failed = (error: string, at: Partial<TaskMergeCheck> = {}): TaskMergeCheck => ({ head: '', tip: brought, ...at, checkedAt, state: 'error', error })
  if (!isSandboxed()) return failed('这台机器上没有沙箱，不在后台跑 git')
  // 副本不在了（任务文件夹被删了）：主人仓库里带回去过的分支照样能试
  const home = existsSync(repo.dir) ? await bringBranchHome(teamId, repo, known) : { ok: true as const, tip: known, uncommitted: 0 }
  if (!home.ok) return failed(home.error)
  brought = home.tip
  const git = `git -C ${quote(repo.root)} -c core.hooksPath=/dev/null -c core.quotePath=false`
  // merge-tree 退出码 1 既可能是冲突、也可能是出错（比如引用不存在）：冲突时第一行是合出来的树，后面是冲突文件
  const tryMerge = (label: string, ours: string, theirs: string): string =>
    `out=$(${git} merge-tree --write-tree --name-only --no-messages ${ours} ${theirs} 2>/dev/null); echo "@@ ${label} $?"; printf '%s\\n' "$out"`
  const script = [
    `head=$(${git} rev-parse -q --verify HEAD) || { echo @@NO_HEAD; exit 0; }`,
    `tip=$(${git} rev-parse -q --verify ${quote(`refs/heads/${repo.branch}`)}) || { echo @@NO_BRANCH; exit 0; }`,
    'echo "@@HEAD $head"; echo "@@TIP $tip"',
    `[ "$(${git} rev-list --count ${quote(repo.base)}..$tip)" = 0 ] && { echo @@EMPTY; exit 0; }`,
    `${git} merge-base --is-ancestor $tip $head && { echo @@MERGED; exit 0; }`,
    tryMerge('main', '$head', '$tip'),
    // 别的任务：分支还在、而且还有没合进主人版本的提交，才值得试
    ...others.map((other, i) => `o=$(${git} rev-parse -q --verify ${quote(`refs/heads/${other.branch}`)}) && ! ${git} merge-base --is-ancestor $o $head && { ${tryMerge(String(i), '$tip', '$o')}; }`),
    'exit 0'
  ].join('\n')
  // merge-tree 要往主人的 .git 里写合出来的树，所以在 ownerEnv
  const result = await ownerEnv(teamId, repo.root).exec(script, { timeout: 120 })
  if (!result.ok) return failed(result.error.message)
  const lines = result.value.stdout.split('\n')
  const value = (key: string): string | undefined => lines.find(line => line.startsWith(`@@${key} `))?.slice(key.length + 3).trim()
  if (lines.includes('@@NO_HEAD')) return failed('主人的仓库还没有任何提交')
  if (lines.includes('@@NO_BRANCH')) return failed(`分支 ${repo.branch} 已经不在了`)
  const head = value('HEAD')
  const tip = value('TIP')
  if (result.value.exitCode !== 0 || !head || !tip) return failed((result.value.stderr || result.value.stdout).trim().slice(0, 300) || `退出码 ${result.value.exitCode}`)
  const at = { head, tip, checkedAt, ...(home.uncommitted ? { uncommitted: home.uncommitted } : {}) }
  if (lines.includes('@@EMPTY')) return { ...at, state: 'empty' }
  if (lines.includes('@@MERGED')) return { ...at, state: 'merged' }
  const sections = new Map<string, { code: number; out: string[] }>()
  let current: { code: number; out: string[] } | undefined
  for (const line of lines) {
    const mark = /^@@ (\S+) (\d+)$/.exec(line)
    if (mark) sections.set(mark[1], current = { code: Number(mark[2]), out: [] })
    else if (current && line) current.out.push(line)
  }
  const conflicts = (section?: { code: number; out: string[] }): string[] | null =>
    section?.code === 0 ? [] : section?.code === 1 && /^[0-9a-f]{40,64}$/.test(section.out[0] ?? '') ? section.out.slice(1) : null
  const files = conflicts(sections.get('main'))
  if (!files) return failed(`试合并没算出来（merge-tree 退出码 ${sections.get('main')?.code ?? '无'}）`, at)
  const clashes = others.flatMap((other, i) => {
    const hit = conflicts(sections.get(String(i)))
    return hit?.length ? [{ threadId: other.threadId, branch: other.branch, files: hit }] : []
  })
  return { ...at, state: files.length ? 'conflict' : 'clean', ...(files.length ? { files } : {}), ...(clashes.length ? { clashes } : {}) }
}

const SNAPSHOT_MESSAGE = 'OpenPipal：删项目前留下的快照——这份任务副本里还没提交的改动（含没跟踪的新文件，不含被忽略的）'

/**
 * 删项目之前调：这个项目每份还在的任务副本里，没提交的改动在它自己的分支上提交成快照，再把分支带回主人的仓库——副本跟着项目文件夹进废纸篓以后，
 * 主人仓库里的 task/xxx 就是这份活。副本停在某个提交上、不在任务分支上（比如改基改到一半）时另留一条 <分支>-detached-<提交> 指着它。
 * 哪份没存成只记日志、不拦着删：项目文件夹整个进废纸篓，文件都还在。
 * 只认对话记录里登记过的副本：任务文件夹里的东西 AI 写得到，照它去找仓库等于让它自己挑往哪个仓库里写。
 */
export async function keepTaskRepoWork(teamId: string): Promise<void> {
  if (!isSandboxed()) return
  const records = (await listConversations()).flatMap(c => c.teamId === teamId && c.config?.teamThread?.repo ? [c.config.teamThread] : [])
  for (const { repo, merge } of records) {
    if (!repo || !existsSync(repo.dir)) continue
    const git = `git -C ${quote(repo.dir)} -c core.hooksPath=/dev/null`
    // 快照没提交成（比如这台机器没配 git 身份）也接着把已经提交的带回去
    const snapshot = `if [ -n "$(${git} status --porcelain)" ]; then ${git} add -A && ${git} -c commit.gpgsign=false commit --no-verify -q -m ${quote(SNAPSHOT_MESSAGE)} >&2 || echo "快照没提交成" >&2; fi`
    const home = await bringBranchHome(teamId, repo, merge?.tip || repo.base, { before: snapshot, keepHead: true })
    if (!home.ok) console.warn(`[TeamRepo] 删项目前没能把 ${repo.branch} 留在主人的仓库里（文件跟着项目文件夹进废纸篓）: ${home.error}`)
  }
}
