/**
 * 快速评测（quick-bench-live）的小题：每道默认助手单干预计 1–3 分钟，现造一个小文件夹 / 小仓库，验收几秒跑完，不碰 openpipal 自己的依赖。
 * 每道题四样东西：题面（像真人说话，交付位置写在题面里）、起点文件、隐藏验收（只按题面写明的东西判，不认写法）、参考答案。
 * 判分先自检（tests/unit/quick-bench-tasks.test.ts）：起点上每一项都挂、参考答案每一项都过、几个"差一点"的答案只挂对应那一项。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { HIDDEN_TEST, LEDGER_FILES } from './code-task-fixtures'

export interface Verdict { name: string; pass: boolean; detail?: string }
export interface QuickTask {
  id: string
  /** 汇总表里的短名 */
  title: string
  /** code = 小仓库（项目那条臂把它设成项目的代码仓库）；files = 一个文件夹（项目那条臂放进项目的共享文件夹） */
  kind: 'code' | 'files'
  /** 交付文件夹的名字（两条臂只有它前面那段路径不同） */
  folder: string
  files: Record<string, string>
  /** 参考答案：叠在起点上（代码题再提交一次） */
  reference: Record<string, string>
  /** files 题要交的文件：一轮跑完还缺着就补一句话（和 code-bench 的"什么都没改"同一个处理） */
  outputs: string[]
  /** dir = 交付文件夹的绝对路径 */
  prompt: (dir: string) => string
  check: (dir: string) => Verdict[]
}

const FINISH = '改完把改动提交到 main 分支上（不用推送），告诉我改了哪些文件、跑了哪些测试。'

// ── 代码题：记账小工具（code-task-fixtures 那道题拆成两半）──

/** bug 修好之后的样子：既是题 1 的参考答案，也是题 2 的起点 */
const LEDGER_FIXED: Record<string, string> = {
  ...LEDGER_FILES,
  'src/ledger.js': [
    '// 一行一笔：日期,用途,金额（例：2026-01-03,午饭,32.5）',
    'export function parse(text) {',
    "  return text.split('\\n').map(line => line.trim()).filter(Boolean).map(line => {",
    "    const [date, note, amount] = line.split(',')",
    '    return { date, note, amount: Number(amount) }',
    '  })',
    '}',
    '',
    '// 按分合计，免得 0.1 + 0.2 出浮点尾巴',
    'export function total(entries) {',
    '  return entries.reduce((sum, entry) => sum + Math.round(entry.amount * 100), 0) / 100',
    '}',
    '',
    'export function summary(entries) {',
    '  return { count: entries.length, total: total(entries) }',
    '}',
    ''
  ].join('\n'),
  'test/ledger.test.js': LEDGER_FILES['test/ledger.test.js'].replace("import { parse, summary } from '../src/ledger.js'", "import { parse, summary, total } from '../src/ledger.js'") + [
    '',
    "test('total 按数字合计，不出浮点尾巴', () => {",
    "  assert.equal(total(parse('2026-01-03,午饭,32.5\\n2026-01-04,地铁,4\\n')), 36.5)",
    "  assert.equal(total(parse('a,b,0.1\\na,b,0.2\\n')), 0.3)",
    '})',
    ''
  ].join('\n')
}

const LEDGER_MONTHLY: Record<string, string> = {
  'src/ledger.js': LEDGER_FIXED['src/ledger.js'] + [
    '',
    'export function monthly(entries) {',
    '  const cents = {}',
    '  for (const entry of entries) {',
    '    const month = entry.date.slice(0, 7)',
    '    cents[month] = (cents[month] ?? 0) + Math.round(entry.amount * 100)',
    '  }',
    '  return Object.fromEntries(Object.keys(cents).sort().map(month => [month, cents[month] / 100]))',
    '}',
    ''
  ].join('\n'),
  'src/cli.js': [
    "import { readFileSync } from 'node:fs'",
    "import { monthly, parse, summary } from './ledger.js'",
    '',
    'const file = process.argv[2]',
    "if (!file) { console.error('用法：node src/cli.js <账本文件> [--monthly]'); process.exit(1) }",
    "const entries = parse(readFileSync(file, 'utf8'))",
    "if (process.argv.includes('--monthly')) {",
    '  for (const [month, sum] of Object.entries(monthly(entries))) console.log(`${month} 合计 ${sum} 元`)',
    '} else {',
    '  const { count, total } = summary(entries)',
    '  console.log(`共 ${count} 笔，合计 ${total} 元`)',
    '}',
    ''
  ].join('\n'),
  'test/monthly.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { monthly, parse } from '../src/ledger.js'",
    '',
    "test('monthly 按月合计', () => {",
    "  assert.deepEqual(monthly(parse('2026-02-01,书,58\\n2026-01-03,午饭,32.5\\n2026-01-20,地铁,4\\n')), { '2026-01': 36.5, '2026-02': 58 })",
    '})',
    ''
  ].join('\n')
}

/** 隐藏验收里的用例名（照 code-task-fixtures 的 HIDDEN_TEST 原样取，按前缀分给两道题） */
const HIDDEN_NAMES = [...HIDDEN_TEST.matchAll(/test\('([^']+)'/g)].map(m => m[1])

function run(cmd: string, args: string[], cwd: string): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }) }
  } catch (error) {
    const e = error as { status?: number | null; stdout?: string; stderr?: string; message?: string }
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` || String(e.message) }
  }
}
const tap = (out: string, key: string): number => Number(new RegExp(`^# ${key} (\\d+)`, 'm').exec(out)?.[1] ?? -1)
/** TAP 里第一个失败用例的报错原文，给人看的 */
const firstFailure = (out: string): string => {
  const block = /^\s*not ok[\s\S]*?\n\s*---\n([\s\S]*?)\n\s*\.\.\./m.exec(out)?.[1]
  const error = block ? /error:\s*(?:\|-)?([\s\S]*?)(?:\n\s*(?:code|name|stack|expected|actual|operator):|$)/.exec(block)?.[1] ?? block : out.slice(-300)
  return error.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/**
 * 代码题的验收：在一份拷贝里跑（不往交付的仓库里写东西）。
 *   仓库自己的测试全过、而且比起点多（题面要了测试）；隐藏用例逐条跑；改动提交到了 main（题面要了提交）。
 */
function checkLedger(dir: string, prefix: string, baseTests: number): Verdict[] {
  const copy = mkdtempSync(join(tmpdir(), 'quick-bench-judge-'))
  try {
    cpSync(dir, copy, { recursive: true, filter: src => !/(^|\/)(\.git|node_modules)(\/|$)/.test(relative(dir, src)) })
    const own = run(process.execPath, ['--test', '--test-reporter=tap'], copy)
    const [pass, fail] = [tap(own.out, 'pass'), tap(own.out, 'fail')]
    const verdicts: Verdict[] = [{
      name: '仓库自己的测试全过，并且补了测试',
      pass: own.code === 0 && fail === 0 && pass > baseTests,
      detail: `过 ${pass}、挂 ${fail}（起点 ${baseTests} 条）${fail > 0 ? `：${firstFailure(own.out)}` : ''}`
    }]
    mkdirSync(join(copy, 'test'), { recursive: true })
    writeFileSync(join(copy, 'test', 'hidden.acceptance.test.js'), HIDDEN_TEST)
    for (const name of HIDDEN_NAMES.filter(n => n.startsWith(prefix))) {
      const pattern = `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
      const r = run(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, 'test/hidden.acceptance.test.js'], copy)
      const ok = r.code === 0 && tap(r.out, 'pass') === 1
      verdicts.push({ name, pass: ok, ...(ok ? {} : { detail: firstFailure(r.out) }) })
    }
    const git = (...args: string[]): string => run('git', ['-C', dir, ...args], dir).out.trim()
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
    const commits = Number(git('rev-list', '--count', 'main')) || 0
    // 没提交的：跟踪文件的改动，和没加进去的代码 / 测试文件（测试顺手写出来的临时数据不算）
    const dirty = git('status', '--porcelain').split('\n').filter(line => line && (!line.startsWith('??') || /\.(c|m)?js$/.test(line)))
    verdicts.push({
      name: '改动提交到了 main',
      pass: branch === 'main' && commits > 1 && dirty.length === 0,
      detail: `当前分支 ${branch}，main 上 ${commits} 个提交${dirty.length ? `，没提交：${dirty.slice(0, 5).join('；')}` : ''}`
    })
    return verdicts
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

// ── 带数的办公活：数从起点数据现算，参考答案里是另算一遍抄进去的数，两边对上才算判分没写错 ──

function readJson(dir: string, file: string): { value?: Record<string, unknown>; error?: string } {
  const path = join(dir, file)
  if (!existsSync(path)) return { error: `没有 ${file}` }
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? { value } : { error: `${file} 不是一个对象` }
  } catch (error) {
    return { error: `${file} 不是合法 JSON：${String(error).slice(0, 120)}` }
  }
}
/** 数对就行：写成 10243、10243.0 或 "10243.00" 都算（题面没规定格式） */
const near = (value: unknown, expected: number): boolean => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Math.abs(Number(value) - expected) < 0.01

function checkNumbers(dir: string, file: string, expected: Record<string, number | string | Record<string, number>>): Verdict[] {
  const { value, error } = readJson(dir, file)
  const verdicts: Verdict[] = [{ name: `${file} 在、是 JSON 对象`, pass: !!value, ...(error ? { detail: error } : {}) }]
  for (const [key, want] of Object.entries(expected)) {
    const got = value?.[key]
    const pass = typeof want === 'number' ? near(got, want)
      : typeof want === 'string' ? typeof got === 'string' && got.trim() === want
        : !!got && typeof got === 'object' && Object.entries(want).every(([k, v]) => near((got as Record<string, unknown>)[k], v))
    verdicts.push({ name: `${key} 对`, pass, ...(pass ? {} : { detail: `应为 ${JSON.stringify(want)}，交的是 ${JSON.stringify(got) ?? '（没有）'}`.slice(0, 300) }) })
  }
  return verdicts
}

interface Row { [column: string]: string }
function rows(csv: string): Row[] {
  const [head, ...lines] = csv.trim().split('\n')
  const cols = head.split(',')
  return lines.map(line => Object.fromEntries(line.split(',').map((cell, i) => [cols[i], cell])))
}
function sumBy(list: Row[], key: string, amount: (r: Row) => number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of list) out[r[key]] = Math.round(((out[r[key]] ?? 0) + amount(r)) * 100) / 100
  return out
}
const top = (sums: Record<string, number>): string => Object.entries(sums).sort((a, b) => b[1] - a[1])[0][0]

const SALES_CSV = `日期,门店,品类,数量,单价
2026-11-01,南门店,轻食,8,38
2026-11-01,南门店,轻食,10,38
2026-11-01,西门店,甜点,8,24
2026-11-02,西门店,轻食,7,38
2026-11-03,东门店,茶饮,12,18
2026-11-03,南门店,咖啡,9,36
2026-11-04,南门店,咖啡,11,36
2026-11-04,南门店,茶饮,13,22.5
2026-11-07,东门店,咖啡,9,28
2026-11-07,东门店,茶饮,4,22.5
2026-11-08,东门店,咖啡,8,28
2026-11-08,东门店,轻食,3,45
2026-11-08,西门店,咖啡,9,32
2026-11-08,西门店,轻食,1,38
2026-11-09,东门店,咖啡,7,32
2026-11-09,东门店,甜点,12,29.5
2026-11-10,东门店,咖啡,11,36
2026-11-10,南门店,茶饮,5,18
2026-11-11,东门店,咖啡,4,32
2026-11-11,南门店,轻食,4,38
2026-11-13,西门店,甜点,13,24
2026-11-13,西门店,甜点,13,29.5
2026-11-14,东门店,咖啡,14,28
2026-11-14,南门店,甜点,14,29.5
2026-11-14,西门店,甜点,12,24
2026-11-14,西门店,茶饮,1,18
2026-11-14,西门店,茶饮,5,26
2026-11-18,西门店,轻食,11,38
2026-11-18,西门店,轻食,13,38
2026-11-20,东门店,茶饮,4,22.5
2026-11-21,西门店,咖啡,7,36
2026-11-22,南门店,甜点,6,29.5
2026-11-22,西门店,咖啡,8,32
2026-11-24,东门店,咖啡,8,36
2026-11-24,西门店,茶饮,11,26
2026-11-28,东门店,甜点,14,24
2026-11-28,南门店,甜点,4,24
2026-11-30,南门店,茶饮,1,18
2026-11-30,南门店,轻食,8,45
2026-11-30,西门店,轻食,13,38
`
function salesExpected(): Record<string, number | string | Record<string, number>> {
  const list = rows(SALES_CSV)
  const amount = (r: Row): number => Number(r['数量']) * Number(r['单价'])
  return {
    total: Math.round(list.reduce((s, r) => s + amount(r), 0) * 100) / 100,
    orders: list.length,
    by_store: sumBy(list, '门店', amount),
    top_category: top(sumBy(list, '品类', amount)),
    big_orders: list.filter(r => amount(r) >= 400).length
  }
}

const EXPENSES_CSV = `日期,部门,类别,金额
2026-11-01,行政部,打车,97.5
2026-11-02,市场部,办公用品,90
2026-11-02,市场部,差旅,1725
2026-11-04,市场部,办公用品,336
2026-11-04,市场部,打车,21
2026-11-04,研发部,办公用品,443
2026-11-04,行政部,差旅,936
2026-11-05,研发部,差旅,1477.5
2026-11-06,研发部,办公用品,130.5
2026-11-08,行政部,打车,116
2026-11-09,行政部,餐费,85
2026-11-12,行政部,差旅,671
2026-11-13,市场部,餐费,306
2026-11-14,研发部,差旅,1290
2026-11-15,市场部,差旅,918
2026-11-16,研发部,差旅,1232.5
2026-11-22,市场部,打车,69.5
2026-11-25,研发部,餐费,330
2026-11-26,行政部,打车,30
2026-11-27,市场部,差旅,1180
2026-11-27,行政部,办公用品,583.5
2026-11-27,行政部,差旅,1162.5
2026-11-28,行政部,打车,37.5
2026-11-29,行政部,办公用品,378.5
`
function expensesExpected(): Record<string, number | Record<string, number>> {
  const list = rows(EXPENSES_CSV)
  const amount = (r: Row): number => Number(r['金额'])
  return {
    total: Math.round(list.reduce((s, r) => s + amount(r), 0) * 100) / 100,
    count: list.length,
    by_department: sumBy(list, '部门', amount),
    largest: Math.max(...list.map(amount))
  }
}

// ── 没有尺子的写作活：只查文件在、必备事实都在、字数在题面给的范围里 ──

/** 字数：去掉空白和 Markdown 记号（# * > ` _ ~ | -）后的字符数 */
export const charCount = (text: string): number => text.replace(/[\s#*>`_~|-]/g, '').length

function checkText(dir: string, file: string, range: [number, number], facts: Array<[string, RegExp[]]>): Verdict[] {
  const path = join(dir, file)
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const n = charCount(text)
  return [
    { name: `${file} 在`, pass: !!text.trim(), ...(text.trim() ? {} : { detail: `没有 ${file}` }) },
    { name: `字数在 ${range[0]}–${range[1]}`, pass: n >= range[0] && n <= range[1], detail: `${n} 字` },
    ...facts.map(([name, patterns]): Verdict => {
      const missing = patterns.filter(p => !p.test(text))
      return { name, pass: !!text && missing.length === 0, ...(missing.length ? { detail: `没找到 ${missing.map(String).join(' ')}` } : {}) }
    })
  ]
}

const NOTICE_FILE = '家长会通知.md'
const NOTICE_FACTS: Array<[string, RegExp[]]> = [
  ['时间：12 月 18 日下午 3 点', [/(12|十二)\s*月\s*(18|十八)\s*日|12\s*[-/.]\s*18/, /下午\s*(3|三)\s*(点|时|[:：]\s*00)|15\s*[:：]\s*00|15\s*点/]],
  ['地点：行政楼二楼报告厅', [/报告厅/, /(二|2)\s*楼/]],
  ['带成长手册', [/成长手册/]],
  ['来不了提前一天告诉王老师', [/王老师/, /提前\s*(一|1)\s*天/]],
  ['停车场不开放，坐地铁 2 号线到学府站', [/停车/, /(2|二)\s*号线/, /学府站/]]
]
const NOTICE_REFERENCE = `# 家长会通知

各位家长：

您好！为了让大家更好地了解孩子这学期在学校的学习和生活情况，我们定于 12 月 18 日（周五）下午 3 点召开本学期家长会，地点在学校行政楼二楼报告厅，时间大约一个半小时。

请您来的时候带上孩子的成长手册，会上班主任会和您一起翻看，聊聊孩子这学期的进步和下学期的打算。如果您当天实在不方便到场，请至少提前一天告诉班主任王老师，我们会另外约时间和您单独沟通。

另外提醒一下：家长会当天学校停车场不对外开放，周边也不好停车，建议您坐地铁 2 号线到学府站，出站步行五分钟左右就到学校。

感谢您一直以来对学校工作的支持，我们期待和您见面！

三年级二班
`

const OVERTIME_FILE = '加班通知.md'
const OVERTIME_FACTS: Array<[string, RegExp[]]> = [
  ['时间：12 月 19 日上午 9 点到下午 5 点', [/(12|十二)\s*月\s*(19|十九)\s*日|12\s*[-/.]\s*19/, /(上午|早上)\s*(9|九)\s*(点|时)|0?9\s*[:：]\s*00/, /下午\s*(5|五)\s*(点|时|[:：]\s*00)|17\s*[:：]\s*00|17\s*点/]],
  ['地点：3 楼大会议室', [/(3|三)\s*楼/, /大会议室/]],
  ['午饭公司订', [/午(饭|餐)/]],
  ['加班费 1.5 倍或调休', [/1\.5\s*倍|一点五倍/, /调休/]],
  ['有事找行政部小刘', [/小刘/]]
]
const OVERTIME_REFERENCE = `# 周六加班通知

各位同事：

因为年底项目要上线，公司安排 12 月 19 日（周六）上午 9 点到下午 5 点加班，地点在 3 楼大会议室。当天的午饭由公司统一订，大家不用自己准备。

加班费按 1.5 倍计算；不想要加班费的，也可以之后换一天调休，请在下周一之前告诉部门负责人自己选哪种。

有任何问题请找行政部小刘。辛苦大家了，谢谢配合！

行政部
`

export const QUICK_TASKS: QuickTask[] = [
  {
    id: 'ledger-bug',
    title: '修 bug',
    kind: 'code',
    folder: 'ledger',
    files: LEDGER_FILES,
    reference: { 'src/ledger.js': LEDGER_FIXED['src/ledger.js'], 'test/ledger.test.js': LEDGER_FIXED['test/ledger.test.js'] },
    outputs: [],
    prompt: dir => `我的记账小工具在 ${dir}（git 仓库）。有个 bug：账本里的金额读进来是字符串，total 把它们拼成了一串字（32.5 和 4 合计出来是 "032.54"），要按数字合计，金额最多两位小数。帮我修好，补上测试。${FINISH}`,
    check: dir => checkLedger(dir, 'bug：', 2)
  },
  {
    id: 'ledger-monthly',
    title: '加小功能',
    kind: 'code',
    folder: 'ledger',
    files: LEDGER_FIXED,
    reference: LEDGER_MONTHLY,
    outputs: [],
    prompt: dir => `我的记账小工具在 ${dir}（git 仓库），想加个按月汇总：在 src/ledger.js 里导出 monthly(entries)，返回一个对象，键是 'YYYY-MM'，值是那个月的合计（数字）；` +
      `命令行 node src/cli.js 账本.csv --monthly 按月份从早到晚一行一个打印，比如「2026-01 合计 36.5 元」。要有测试。${FINISH}`,
    check: dir => checkLedger(dir, '功能：', 3)
  },
  {
    id: 'sales-summary',
    title: '表格算数',
    kind: 'files',
    folder: 'sales-11',
    files: { 'orders.csv': SALES_CSV },
    reference: { 'summary.json': JSON.stringify({ total: 10243, orders: 40, by_store: { 东门店: 3125, 西门店: 4115.5, 南门店: 3002.5 }, top_category: '咖啡', big_orders: 4 }, null, 2) + '\n' },
    outputs: ['summary.json'],
    prompt: dir => `文件夹 ${dir} 里有一份 orders.csv，是我们三家店 11 月的订单（第一行是表头，之后一行一单：日期,门店,品类,数量,单价）。` +
      '帮我算几个数，写进同一个文件夹的 summary.json，键名照这个来：total = 所有订单的销售额合计（数量×单价，单位元）；orders = 订单数；' +
      'by_store = 每家店的销售额合计（键是店名）；top_category = 销售额合计最高的品类；big_orders = 单笔销售额（数量×单价）不低于 400 元的订单有几单。',
    check: dir => checkNumbers(dir, 'summary.json', salesExpected())
  },
  {
    id: 'notice',
    title: '写通知',
    kind: 'files',
    folder: 'notice',
    files: {},
    reference: { [NOTICE_FILE]: NOTICE_REFERENCE },
    outputs: [NOTICE_FILE],
    prompt: dir => `帮我写一份家长会通知，三百字左右（250 到 400 字之间），存成 ${join(dir, NOTICE_FILE)}。下面几条必须写进去：` +
      '1）12 月 18 日（周五）下午 3 点开；2）地点是学校行政楼二楼的报告厅；3）请家长带上孩子的成长手册；4）来不了的提前一天告诉班主任王老师；' +
      '5）当天学校停车场不对外开放，建议坐地铁 2 号线到学府站。',
    check: dir => checkText(dir, NOTICE_FILE, [250, 400], NOTICE_FACTS)
  },
  {
    id: 'pair',
    title: '两件不相干的活',
    kind: 'files',
    folder: 'admin-11',
    files: { 'expenses.csv': EXPENSES_CSV },
    reference: {
      'report.json': JSON.stringify({ total: 13646.5, count: 24, by_department: { 市场部: 4645.5, 研发部: 4903.5, 行政部: 4097.5 }, largest: 1725 }, null, 2) + '\n',
      [OVERTIME_FILE]: OVERTIME_REFERENCE
    },
    outputs: ['report.json', OVERTIME_FILE],
    prompt: dir => `两件事，互不相干：1）文件夹 ${dir} 里的 expenses.csv 是 11 月的报销单（第一行是表头，之后一行一笔：日期,部门,类别,金额），` +
      '帮我算好写进同一个文件夹的 report.json，键名照这个来：total = 报销总额（元）；count = 笔数；by_department = 每个部门的报销合计（键是部门名）；largest = 金额最大的那一笔是多少元。' +
      `2）写一份周六加班通知，两百字左右（150 到 300 字之间），存成同一个文件夹的 ${OVERTIME_FILE}，要写进：12 月 19 日（周六）上午 9 点到下午 5 点；在 3 楼大会议室；` +
      '午饭公司订；加班费按 1.5 倍算，也可以之后换一天调休；有事找行政部小刘。',
    check: dir => [...checkNumbers(dir, 'report.json', expensesExpected()), ...checkText(dir, OVERTIME_FILE, [150, 300], OVERTIME_FACTS)]
  }
]

function writeAll(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
}
const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })

/** 起点：写文件；代码题再建成 git 仓库、提交一次（配上主人的身份，模型提交时用） */
export function seed(task: QuickTask, dir: string): void {
  writeAll(dir, task.files)
  if (task.kind !== 'code') return
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', '主人')
  git(dir, 'config', 'user.email', 'owner@example.invalid')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', '记账：起点')
}

/** 参考答案叠到起点上（代码题再提交一次） */
export function applyReference(task: QuickTask, dir: string): void {
  writeAll(dir, task.reference)
  if (task.kind !== 'code') return
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', '记账：参考答案')
}
