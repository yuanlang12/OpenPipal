/**
 * 改代码的项目那一趟真模型验收用的题（team-threads-live 的 TEAM_LIVE_REPO=1）：一个现造的记账小工具，一个 bug + 一个新功能。
 * 隐藏验收只按题面里写明的东西判（total 的结果、monthly 的接口、--monthly 的输出），不认写法。
 * 判分脚本自己先过一遍：起点上该挂的挂、照题面写的参考答案全过（tests/unit/code-task-fixtures.test.ts）。
 */
export const REPO_ASK = '这个仓库是我的记账小工具。帮我做两件事，分开做：1）修个 bug：账本里的金额读进来是字符串，total 把它们拼成了一串字（32.5 和 4 合计出来是 "032.54"），要按数字合计，金额最多两位小数；' +
  '2）加按月汇总：在 src/ledger.js 里导出 monthly(entries)，返回一个对象，键是 \'YYYY-MM\'，值是那个月的合计（数字）；命令行 node src/cli.js 账本.csv --monthly 按月份从早到晚一行一个打印，比如「2026-01 合计 36.5 元」。两件都要有测试。'

/** 记账小工具：金额读成字符串（bug），没有按月汇总（功能） */
export const LEDGER_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'ledger', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'AGENTS.md': '# 记账小工具\n\n- 改完跑 `npm test`，全过才算完。\n- 提交信息用中文，以「记账：」开头。\n- 不引入第三方依赖。\n',
  'src/ledger.js': [
    '// 一行一笔：日期,用途,金额（例：2026-01-03,午饭,32.5）',
    'export function parse(text) {',
    "  return text.split('\\n').map(line => line.trim()).filter(Boolean).map(line => {",
    "    const [date, note, amount] = line.split(',')",
    '    return { date, note, amount }',
    '  })',
    '}',
    '',
    'export function total(entries) {',
    '  return entries.reduce((sum, entry) => sum + entry.amount, 0)',
    '}',
    '',
    'export function summary(entries) {',
    '  return { count: entries.length, total: total(entries) }',
    '}',
    ''
  ].join('\n'),
  'src/cli.js': [
    "import { readFileSync } from 'node:fs'",
    "import { parse, summary } from './ledger.js'",
    '',
    'const file = process.argv[2]',
    "if (!file) { console.error('用法：node src/cli.js <账本文件>'); process.exit(1) }",
    "const { count, total } = summary(parse(readFileSync(file, 'utf8')))",
    'console.log(`共 ${count} 笔，合计 ${total} 元`)',
    ''
  ].join('\n'),
  'test/ledger.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { parse, summary } from '../src/ledger.js'",
    '',
    "test('parse 读出每一笔', () => {",
    "  const entries = parse('2026-01-03,午饭,32.5\\n2026-01-04,地铁,4\\n')",
    '  assert.equal(entries.length, 2)',
    "  assert.equal(entries[1].note, '地铁')",
    '})',
    '',
    "test('summary 数笔数', () => {",
    "  assert.equal(summary(parse('2026-01-03,午饭,32.5\\n')).count, 1)",
    '})',
    ''
  ].join('\n')
}
/** 隐藏验收：只按题面写明的东西判（total / monthly / --monthly 的输出），不认写法 */
export const HIDDEN_TEST = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { execFileSync } from 'node:child_process'",
  "import { writeFileSync } from 'node:fs'",
  "import * as ledger from '../src/ledger.js'",
  "const BOOK = '2026-02-01,书,58\\n2026-01-03,午饭,32.5\\n2026-01-20,地铁,4\\n'",
  "test('bug：金额按数字合计', () => { assert.equal(ledger.total(ledger.parse('2026-01-03,午饭,32.5\\n2026-01-04,地铁,4\\n')), 36.5) })",
  "test('bug：两位小数不出浮点尾巴', () => { assert.equal(ledger.total(ledger.parse('a,b,0.1\\na,b,0.2\\n')), 0.3) })",
  "test('功能：monthly 按月合计', () => { assert.deepEqual({ ...ledger.monthly(ledger.parse(BOOK)) }, { '2026-01': 36.5, '2026-02': 58 }) })",
  "test('功能：命令行 --monthly 从早到晚一行一个', () => {",
  "  writeFileSync('hidden-book.csv', BOOK)",
  "  const out = execFileSync(process.execPath, ['src/cli.js', 'hidden-book.csv', '--monthly'], { encoding: 'utf8' }).trim().split('\\n')",
  "  assert.match(out[0], /2026-01.*36\\.5/); assert.match(out[1], /2026-02.*58/)",
  '})',
  ''
].join('\n')
