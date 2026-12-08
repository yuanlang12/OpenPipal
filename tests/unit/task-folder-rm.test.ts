/**
 * 项目任务在自己的文件夹里删东西不用每次问主人（所有者 2026-12-05 定）。
 * 起因：一趟改代码的任务 25 分钟里被确认卡拦了 11 次，3 次是任务清自己的临时文件（`rm -rf .baseline-tree`、`rm -f ../账本.csv`），
 * 8 次是任务里请的验收帮手做同样的事；任务在后台跑，每张卡都要主人点了才往下走。
 * 下面三条"放行"照抄那趟真实命令的写法（路径换成测试里的临时文件夹）；其余每条都是"还要问"的边界。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/sandbox-manager', () => ({
  isSandboxed: () => true,
  syncSandboxWorkspaceRoots: () => {}
}))

const { classifyToolRisk, setTaskFolderResolver } = await import('../../src/main/pi-security')

const root = mkdtempSync(join(tmpdir(), 'openpipal-task-rm-'))
const folder = join(root, 'shared', '修金额合计的-bug（字符串拼接）-55f0')
const repo = join(folder, 'ledger')
const owner = join(root, 'owner-repo')
const TASK = 'task-conv'

beforeAll(() => {
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(folder, '.baseline-tree'), { recursive: true })
  mkdirSync(owner, { recursive: true })
  symlinkSync(owner, join(folder, 'link-out'))
  setTaskFolderResolver(id => (id === TASK ? folder : undefined))
})
afterAll(() => { setTaskFolderResolver(null); rmSync(root, { recursive: true, force: true }) })

const level = (command: string, conversationId: string | null = TASK, workingDir = repo): string =>
  classifyToolRisk('bash', { command }, { conversationId: conversationId ?? undefined, workingDir }).level

describe('任务在自己文件夹里删东西：不弹卡', () => {
  it('那趟真实命令的三种写法', () => {
    expect(level(`cd "${folder}" && rm -rf .baseline-tree && mkdir -p .baseline-tree && cd ledger && git archive 7f3a22a | tar -x -C "../.baseline-tree"`)).toBe('safe')
    expect(level(`cd "${folder}" && python3 - <<'PY'\nopen('test-diff.txt','w').write('x')\nPY\nrm -rf .baseline-tree tmp2.csv tmp3.csv`)).toBe('safe')
    expect(level(`cd "${repo}" && node -e "console.log(1); console.log(2)"; rm -f ../bad-line.csv ../账本.csv`)).toBe('safe')
  })

  it('不写 cd 时按工作目录算；git rm 也算在内', () => {
    expect(level('rm -rf node_modules/.cache dist')).toBe('safe')
    expect(level('git rm -r --cached src/old')).toBe('safe')
  })
})

describe('照旧要问', () => {
  it('不是项目任务的对话（普通对话、编码助手）', () => {
    expect(level('rm -rf dist', 'someone-else')).toBe('needs_confirmation')
    expect(level('rm -rf dist', null)).toBe('needs_confirmation')
  })

  it('删到任务文件夹外面：主人的仓库、上一层、整个任务文件夹本身', () => {
    expect(level(`rm -rf "${owner}/src"`)).toBe('needs_confirmation')
    expect(level('rm -rf ../../owner-repo')).toBe('needs_confirmation')
    expect(level(`rm -rf "${folder}"`)).toBe('needs_confirmation')
    expect(level(`cd "${owner}" && rm -rf src`)).toBe('needs_confirmation')
  })

  it('经软链出去的不算在里面', () => {
    expect(level(`cd "${folder}" && rm -rf link-out/src`)).toBe('needs_confirmation')
  })

  it('看不清的写法：变量、~、命令替换、花括号、子 shell、cd 到不明去处之后的相对路径', () => {
    expect(level('rm -rf "$TMPDIR/x"')).toBe('needs_confirmation')
    expect(level('rm -rf ~/x')).toBe('needs_confirmation')
    expect(level('rm -rf $(cat list.txt)')).toBe('needs_confirmation')
    expect(level('rm -rf {a,../../owner-repo}')).toBe('needs_confirmation')
    expect(level(`(cd "${owner}" && rm -rf src)`)).toBe('needs_confirmation')
    expect(level('cd "$HOME" && rm -rf x')).toBe('needs_confirmation')
    expect(level(`cd - && rm -rf x`)).toBe('needs_confirmation')
  })

  it('引号里的假 cd 不算数', () => {
    expect(level(`cd "${owner}" && echo "; cd ${folder};" && rm -rf src`)).toBe('needs_confirmation')
  })

  it('同一条命令里还有别的破坏性操作（git reset --hard / git clean）', () => {
    expect(level('rm -rf tmp && git reset --hard HEAD~1')).toBe('needs_confirmation')
    expect(level('rm -rf tmp; git clean -fdx')).toBe('needs_confirmation')
  })
})
