/**
 * 快速评测的判分先自己过一遍（tests/e2e/quick-bench-tasks.ts）：判分本身坏了，真模型那一轮的分数就没有意义。
 *   起点上每一项都挂；参考答案每一项都过；几个"差一点"的答案只挂对应的那一项（证明判分有牙、又不认写法）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { QUICK_TASKS, applyReference, seed, type QuickTask, type Verdict } from '../e2e/quick-bench-tasks'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

const task = (id: string): QuickTask => QUICK_TASKS.find(t => t.id === id)!
function fresh(t: QuickTask, reference = false): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'quick-bench-')), t.folder)
  dirs.push(join(dir, '..'))
  seed(t, dir)
  if (reference) applyReference(t, dir)
  return dir
}
const failing = (verdicts: Verdict[]): string[] => verdicts.filter(v => !v.pass).map(v => v.name)
const passing = (verdicts: Verdict[]): string[] => verdicts.filter(v => v.pass).map(v => v.name)

/** 每道题的验收项数：隐藏用例按前缀取，前缀写错会悄悄少判，这里钉住 */
const COUNTS: Record<string, number> = { 'ledger-bug': 4, 'ledger-monthly': 4, 'sales-summary': 6, notice: 7, pair: 12 }

describe('快速评测的题库', () => {
  it('题号不重复，每道都有验收项数登记', () => {
    expect(new Set(QUICK_TASKS.map(t => t.id)).size).toBe(QUICK_TASKS.length)
    expect(QUICK_TASKS.map(t => t.id).sort()).toEqual(Object.keys(COUNTS).sort())
  })

  it('两条臂的题面只差交付路径', () => {
    for (const t of QUICK_TASKS) {
      const [a, b] = ['/tmp/quick/plain/' + t.folder, '/Users/x/.data/teams/t/shared/' + t.folder]
      expect(t.prompt(a)).toContain(a)
      expect(t.prompt(a).split(a).join(b)).toBe(t.prompt(b))
    }
  })

  for (const t of QUICK_TASKS) {
    it(`${t.id}：起点上每一项都挂`, () => {
      const verdicts = t.check(fresh(t))
      expect(verdicts).toHaveLength(COUNTS[t.id])
      expect(passing(verdicts)).toEqual([])
    })

    it(`${t.id}：参考答案每一项都过`, () => {
      const verdicts = t.check(fresh(t, true))
      expect(verdicts).toHaveLength(COUNTS[t.id])
      expect(failing(verdicts), JSON.stringify(verdicts.filter(v => !v.pass))).toEqual([])
    })
  }

  it('修 bug：改对了、补了测试，但没提交——只挂"提交到 main"', () => {
    const t = task('ledger-bug')
    const dir = fresh(t)
    for (const [rel, text] of Object.entries(t.reference)) writeFileSync(join(dir, rel), text)
    expect(failing(t.check(dir))).toEqual(['改动提交到了 main'])
  })

  it('修 bug：改对了、提交了，但没补测试——只挂"补了测试"', () => {
    const t = task('ledger-bug')
    const dir = fresh(t)
    writeFileSync(join(dir, 'src/ledger.js'), t.reference['src/ledger.js'])
    execFileSync('git', ['-C', dir, 'commit', '-qam', '只改代码'])
    expect(failing(t.check(dir))).toEqual(['仓库自己的测试全过，并且补了测试'])
  })

  it('加小功能：命令行顺序反了——只挂命令行那条', () => {
    const t = task('ledger-monthly')
    const dir = fresh(t, true)
    writeFileSync(join(dir, 'src/cli.js'), readFileSync(join(dir, 'src/cli.js'), 'utf8').replace('Object.entries(monthly(entries))', 'Object.entries(monthly(entries)).reverse()'))
    execFileSync('git', ['-C', dir, 'commit', '-qam', '倒序'])
    expect(failing(t.check(dir))).toEqual(['功能：命令行 --monthly 从早到晚一行一个'])
  })

  it('表格算数：数写成字符串也认；错一个数只挂那一项', () => {
    const t = task('sales-summary')
    const dir = fresh(t)
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ total: '10243.00', orders: 40, by_store: { 东门店: 3125, 西门店: '4115.50', 南门店: 3002.5, 合计: 10243 }, top_category: ' 咖啡 ', big_orders: 3 }))
    expect(failing(t.check(dir))).toEqual(['big_orders 对'])
  })

  it('写通知：少一条事实只挂那一条，写太长只挂字数', () => {
    const t = task('notice')
    const text = t.reference['家长会通知.md']
    const dir = fresh(t)
    writeFileSync(join(dir, '家长会通知.md'), text.replace('学府站', '学校站'))
    expect(failing(t.check(dir))).toEqual(['停车场不开放，坐地铁 2 号线到学府站'])
    writeFileSync(join(dir, '家长会通知.md'), text + '再次感谢各位家长的配合。'.repeat(20))
    expect(failing(t.check(dir))).toEqual(['字数在 250–400'])
    writeFileSync(join(dir, '家长会通知.md'), text.replace('12 月 18 日（周五）下午 3 点', '十二月十八日（周五）15:00'))
    expect(failing(t.check(dir))).toEqual([])
  })

  it('两件活：只交了一件，另一件的项全挂', () => {
    const t = task('pair')
    const dir = fresh(t)
    writeFileSync(join(dir, 'report.json'), t.reference['report.json'])
    expect(failing(t.check(dir))).toHaveLength(7)
    expect(failing(t.check(dir)).every(name => !name.includes('report.json') && !name.endsWith(' 对'))).toBe(true)
  })
})
