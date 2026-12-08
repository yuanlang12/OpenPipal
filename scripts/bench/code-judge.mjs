#!/usr/bin/env node
/**
 * 中型开发题的判分（题在 scripts/bench/code-tasks.json，起点快照和自检记录在 ~/openpipal-bench/code/<id>/）。
 * 拿 AI 做完的那份仓库（工作区原样，提交没提交都算）复制一份，盖上隐藏测试，量四样：
 *   1. 新功能用例（起点上不过、参考答案上过的）过了几条
 *   2. 隐藏测试里本来就过的用例坏了几条
 *   3. 两边 tsc 的错误数
 *   4. 全量单测：起点上过的用例少过了几条（隐藏测试那几个文件不算，它们在第 1、2 样里判）
 * 不认写法，只认测试；判分前自己先拿参考答案和起点各跑一遍（--selfcheck），满分和零分都对上才算判分没坏。
 *
 *   node scripts/bench/code-judge.mjs <题 id> <做完的仓库> <输出目录>
 *   node scripts/bench/code-judge.mjs --selfcheck <题 id>
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const BENCH = join(homedir(), 'openpipal-bench', 'code')
const TASKS = JSON.parse(readFileSync(join(MAIN, 'scripts/bench/code-tasks.json'), 'utf8'))
// 资料库那题按 localeCompare 排序，中文环境按拼音排会冤枉参考答案（出题时实测）
const ENV = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', CI: '1' }

const rel = name => name.replace(/^.*?\/tests\/unit\//, 'tests/unit/')
const norm = s => s.replace(/(\/T\/[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*?)-[A-Za-z0-9]{6}(?=[/"' ]|$)/g, '$1-XXXXXX')
/** vitest json → Map<"文件 :: 全名", 状态[]>；整个文件没加载起来记一条 */
function cases(file) {
  const m = new Map()
  if (!existsSync(file)) return m
  const add = (k, s) => { if (!m.has(k)) m.set(k, []); m.get(k).push(s) }
  for (const r of JSON.parse(readFileSync(file, 'utf8')).testResults) {
    if (!r.assertionResults?.length) add(`${rel(r.name)} :: <整个文件没加载起来>`, r.status)
    for (const a of r.assertionResults ?? []) add(norm(`${rel(r.name)} :: ${a.fullName}`), a.status)
  }
  return m
}
const passed = (m, k) => (m.get(k) ?? []).filter(s => s === 'passed').length

function vitest(cwd, files, out) {
  const r = spawnSync('npx', ['vitest', 'run', ...files, '--reporter=json', `--outputFile=${out}`], { cwd, env: ENV, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 15 * 60_000 })
  return { exit: r.status, json: out }
}
function tsc(cwd, project) {
  const r = spawnSync('npx', ['tsc', '--noEmit', '-p', project], { cwd, env: ENV, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 10 * 60_000 })
  const text = `${r.stdout}${r.stderr}`
  return { exit: r.status, errors: (text.match(/error TS\d+/g) ?? []).length, first: text.split('\n').filter(l => l.includes('error TS')).slice(0, 8) }
}

export function judge(id, repo, out) {
  const task = TASKS.find(t => t.id === id)
  if (!task) throw new Error(`没有这道题：${id}`)
  const logs = join(BENCH, id, 'logs')
  const tree = join(out, 'judge-tree')
  rmSync(tree, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  execFileSync('cp', ['-c', '-R', repo, tree])
  for (const f of task.hidden) {
    mkdirSync(dirname(join(tree, f)), { recursive: true })
    writeFileSync(join(tree, f), execFileSync('git', ['-C', MAIN, 'show', `${task.commit}:${f}`]))
  }
  const hidden = cases(vitest(tree, task.hidden, join(out, 'hidden.json')).json)
  const baseHidden = cases(join(logs, 'base-hidden.json'))
  const refHidden = cases(join(logs, 'ref-hidden.json'))
  // 新功能用例：参考答案上过、起点上没过；回归用例：两边都过
  const f2p = [...refHidden.keys()].filter(k => passed(refHidden, k) && !passed(baseHidden, k))
  const p2p = [...refHidden.keys()].filter(k => passed(refHidden, k) && passed(baseHidden, k))
  const node = tsc(tree, 'tsconfig.node.json')
  const web = tsc(tree, 'tsconfig.web.json')
  const full = cases(vitest(tree, [], join(out, 'full.json')).json)
  const baseFull = cases(join(logs, 'base-full.json'))
  const inHidden = k => task.hidden.some(f => k.startsWith(`${f} ::`))
  const lost = [...baseFull.keys()].filter(k => !inHidden(k) && passed(baseFull, k) > passed(full, k))
  const result = {
    task: id,
    feature: { passed: f2p.filter(k => passed(hidden, k)).length, total: f2p.length, failed: f2p.filter(k => !passed(hidden, k)) },
    hiddenRegressions: p2p.filter(k => !passed(hidden, k)),
    tsc: { node: node.errors, web: web.errors, first: [...node.first, ...web.first].slice(0, 8) },
    fullLost: lost,
    resolved: false
  }
  // 「做成了」= 新功能用例全过 + 隐藏回归用例一条没坏 + 两边 tsc 零错 + 全量少过零条
  result.resolved = result.feature.passed === result.feature.total && !result.hiddenRegressions.length && !node.errors && !web.errors && !lost.length
  writeFileSync(join(out, 'judge.json'), JSON.stringify(result, null, 2))
  rmSync(tree, { recursive: true, force: true })
  return result
}

const line = r => `${r.task}: 新功能 ${r.feature.passed}/${r.feature.total}，隐藏回归坏 ${r.hiddenRegressions.length}，tsc ${r.tsc.node}+${r.tsc.web}，全量少过 ${r.fullLost.length} → ${r.resolved ? '做成了' : '没做成'}`

const args = process.argv.slice(2)
if (args[0] === '--selfcheck') {
  const id = args[1]
  const out = join(BENCH, id, 'judge-selfcheck')
  const ref = judge(id, join(BENCH, id, 'ref'), join(out, 'ref'))
  const base = judge(id, join(BENCH, id, 'base'), join(out, 'base'))
  console.log(`参考答案 ${line(ref)}`)
  console.log(`起点     ${line(base)}`)
  const ok = ref.resolved && base.feature.passed === 0 && !base.resolved
  console.log(ok ? '判分自检过了' : '判分自检没过')
  process.exit(ok ? 0 : 1)
} else if (args.length === 3) {
  const r = judge(args[0], resolve(args[1]), resolve(args[2]))
  console.log(line(r))
} else {
  console.error('用法：code-judge.mjs <题 id> <做完的仓库> <输出目录> | --selfcheck <题 id>')
  process.exit(2)
}
