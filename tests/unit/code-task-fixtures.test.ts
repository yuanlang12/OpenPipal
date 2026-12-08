/**
 * 改代码那一趟真模型验收的判分脚本先自己过一遍（tests/e2e/code-task-fixtures.ts）：
 * 起点上自己的测试全过、隐藏验收四条全挂；照题面写的参考答案隐藏验收全过。判分本身坏了，真模型那一趟的分数就没有意义。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { HIDDEN_TEST, LEDGER_FILES } from '../e2e/code-task-fixtures'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

function repo(overrides: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'openpipal-ledger-'))
  dirs.push(dir)
  for (const [rel, text] of Object.entries({ ...LEDGER_FILES, ...overrides, 'test/hidden.acceptance.test.js': HIDDEN_TEST })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}

function nodeTest(cwd: string, file: string): { pass: number; fail: number } {
  let out = ''
  try { out = execFileSync(process.execPath, ['--test', file], { cwd, encoding: 'utf8' }) } catch (error) { out = String((error as { stdout?: string }).stdout ?? '') }
  const num = (key: string): number => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(out)?.[1] ?? -1)
  return { pass: num('pass'), fail: num('fail') }
}

const REFERENCE: Record<string, string> = {
  'src/ledger.js': [
    'export function parse(text) {',
    "  return text.split('\\n').map(line => line.trim()).filter(Boolean).map(line => {",
    "    const [date, note, amount] = line.split(',')",
    '    return { date, note, amount: Number(amount) }',
    '  })',
    '}',
    'const cents = value => Math.round(Number(value) * 100)',
    'export function total(entries) { return entries.reduce((sum, e) => sum + cents(e.amount), 0) / 100 }',
    'export function summary(entries) { return { count: entries.length, total: total(entries) } }',
    'export function monthly(entries) {',
    '  const sums = {}',
    '  for (const e of entries) { const key = e.date.slice(0, 7); sums[key] = (sums[key] ?? 0) + cents(e.amount) }',
    '  return Object.fromEntries(Object.keys(sums).sort().map(key => [key, sums[key] / 100]))',
    '}',
    ''
  ].join('\n'),
  'src/cli.js': [
    "import { readFileSync } from 'node:fs'",
    "import { monthly, parse, summary } from './ledger.js'",
    'const entries = parse(readFileSync(process.argv[2], "utf8"))',
    "if (process.argv.includes('--monthly')) for (const [month, sum] of Object.entries(monthly(entries))) console.log(`${month} 合计 ${sum} 元`)",
    'else { const { count, total } = summary(entries); console.log(`共 ${count} 笔，合计 ${total} 元`) }',
    ''
  ].join('\n')
}

describe('改代码那一趟的判分脚本', () => {
  it('起点：仓库自己的测试全过，隐藏验收四条全挂（bug 和新功能都还没做）', () => {
    const dir = repo()
    expect(nodeTest(dir, 'test/ledger.test.js')).toEqual({ pass: 2, fail: 0 })
    expect(nodeTest(dir, 'test/hidden.acceptance.test.js')).toEqual({ pass: 0, fail: 4 })
  })

  it('照题面写的参考答案：隐藏验收全过，仓库自己的测试也不坏', () => {
    const dir = repo(REFERENCE)
    expect(nodeTest(dir, 'test/hidden.acceptance.test.js')).toEqual({ pass: 4, fail: 0 })
    expect(nodeTest(dir, 'test/ledger.test.js')).toEqual({ pass: 2, fail: 0 })
  })
})
