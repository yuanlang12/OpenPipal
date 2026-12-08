/**
 * grep / find / ls 的云端那一半，拿本机 worker 逐字对照：同一个目录、同样的参数，两边交回的文字一样，
 * AI 在本机和云电脑之间切换时看到的就是同一个工具。
 * 云端脚本只用 git 与 POSIX find / printf / head，这里直接在本机 shell 上跑它。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OpenPipalNodeExecutionEnv } from '../../src/main/openpipal-execution-env'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createOpenPipalFindTool,
  createOpenPipalGrepTool,
  createOpenPipalLsTool
} from '../../src/main/agent-runtime/openpipal-search-tools'
import {
  cloudSearchBackend,
  expandBraces,
  globPathspecs,
  parseGitGrepOutput,
  parseListing
} from '../../src/main/cloud-computer-search'

let root: string
let plain: string
let env: OpenPipalNodeExecutionEnv

function write(base: string, relative: string, content: string): void {
  const file = path.join(base, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-search-')))
  execFileSync('git', ['init', '-q', root])
  write(root, 'src/a.ts', 'const beta = 1\nalpha\nBETA upper\n')
  write(root, 'src/B.ts', 'nothing\nbeta in B\n')
  write(root, 'src/deep/c.tsx', 'x\ny\nbeta deep\n')
  write(root, 'docs/readme.md', 'Beta docs\nbeta.lower\n')
  write(root, '中文.txt', '第一行\nbeta 中文\n')
  write(root, 'ignored/x.ts', 'beta ignored\n')
  write(root, '.gitignore', 'ignored/\n')
  write(root, '.env.local', 'beta secret\n')
  write(root, 'config/.env', 'beta secret\n')
  execFileSync('git', ['-C', root, 'add', 'src/a.ts', '.gitignore'])

  plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-search-plain-')))
  write(plain, 'keep.md', 'beta keep\n')
  write(plain, 'skip.log', 'beta skip\n')
  write(plain, '.gitignore', '*.log\n')

  env = new OpenPipalNodeExecutionEnv(root)
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(plain, { recursive: true, force: true })
})

const localGrep = createOpenPipalGrepTool()
const cloudGrep = createOpenPipalGrepTool({}, cloudSearchBackend)
const localFind = createOpenPipalFindTool()
const cloudFind = createOpenPipalFindTool({}, cloudSearchBackend)
const localLs = createOpenPipalLsTool()
const cloudLs = createOpenPipalLsTool({}, cloudSearchBackend)

async function text(tool: { execute: (...args: any[]) => Promise<{ content: unknown }> }, params: object, cwd = root): Promise<string> {
  const result = await tool.execute('call', params, undefined, undefined, { env: new OpenPipalNodeExecutionEnv(cwd) })
  return (result.content as Array<{ text: string }>)[0].text
}

describe('和本机 worker 逐字一致', () => {
  const grepCases: Array<[string, object]> = [
    ['默认', { pattern: 'beta' }],
    ['不分大小写', { pattern: 'beta', ignoreCase: true }],
    ['字面量（点号不当通配）', { pattern: 'beta.lower', literal: true }],
    ['正则', { pattern: 'b[e]ta\\s' }],
    ['按文件名筛', { pattern: 'beta', glob: '*.ts' }],
    ['按相对路径筛', { pattern: 'beta', glob: 'src/**/*.tsx' }],
    ['花括号', { pattern: 'beta', glob: '*.{md,tsx}' }],
    ['连被忽略的一起搜', { pattern: 'beta', includeIgnored: true }],
    ['限定子目录', { pattern: 'beta', path: 'src' }],
    ['单个文件', { pattern: 'beta', path: 'src/a.ts' }],
    ['条数上限', { pattern: 'beta', limit: 2 }],
    ['没命中', { pattern: 'zzz-none' }]
  ]
  for (const [name, params] of grepCases) {
    it(`grep · ${name}`, async () => {
      expect(await text(cloudGrep, params)).toBe(await text(localGrep, params))
    })
  }

  const findCases: Array<[string, object]> = [
    ['按扩展名', { pattern: '*.ts' }],
    ['按相对路径', { pattern: 'src/**' }],
    ['目录本身', { pattern: 'deep' }],
    ['连被忽略的一起找', { pattern: '*.ts', includeIgnored: true }],
    ['条数上限', { pattern: '*', limit: 3 }],
    ['找不到', { pattern: '*.none' }]
  ]
  for (const [name, params] of findCases) {
    it(`find · ${name}`, async () => {
      expect(await text(cloudFind, params)).toBe(await text(localFind, params))
    })
  }

  it('ls · 根目录与子目录', async () => {
    expect(await text(cloudLs, {})).toBe(await text(localLs, {}))
    expect(await text(cloudLs, { path: 'src' })).toBe(await text(localLs, { path: 'src' }))
  })

  it('不是 git 项目也认 .gitignore（grep）', async () => {
    const params = { pattern: 'beta' }
    expect(await text(cloudGrep, params, plain)).toBe(await text(localGrep, params, plain))
  })
})

describe('云端特有的', () => {
  it('上下文行：命中用冒号，上下文用减号', async () => {
    const output = await text(cloudGrep, { pattern: 'beta deep', context: 1 })
    expect(output).toBe('src/deep/c.tsx-2- y\nsrc/deep/c.tsx:3: beta deep')
  })

  it('正则写错：把 git 的原话交给 AI', async () => {
    await expect(text(cloudGrep, { pattern: 'be(ta' })).rejects.toThrow(/missing closing parenthesis|unmatched/i)
  })

  it('不是 git 项目时 find 不认 .gitignore（已知差别）', async () => {
    expect(await text(cloudFind, { pattern: '*.log' }, plain)).toBe('skip.log')
  })

  it('直接调后端：结果形状和本机 worker 一样', async () => {
    const result = await cloudSearchBackend({
      operation: 'ls',
      rootPath: root,
      rootDisplayName: path.basename(root),
      limit: 100,
      maxTraversedEntries: 1000,
      maxGrepFileBytes: 1024,
      maxLineLength: 500,
      maxResultChars: 100_000
    }, { env }, undefined, 1000)
    expect(result).toMatchObject({ operation: 'ls', entryLimitReached: false, resultBudgetReached: false })
  })
})

describe('解析与翻译', () => {
  it('花括号展开成几条', () => {
    expect(expandBraces('*.{ts,tsx}')).toEqual(['*.ts', '*.tsx'])
    expect(expandBraces('{a,b}/{c,d}')).toEqual(['a/c', 'a/d', 'b/c', 'b/d'])
    expect(expandBraces('plain')).toEqual(['plain'])
  })

  it('不带 / 的 glob 匹配任意层的文件名', () => {
    expect(globPathspecs('*.ts')).toEqual([':(glob)**/*.ts'])
    expect(globPathspecs('./src/*.ts')).toEqual([':(glob)src/*.ts'])
  })

  it('git grep 的输出：文件名、分段、命中与上下文', () => {
    const parsed = parseGitGrepOutput(
      'a.txt\n1-alpha\n2:beta\n--\n9:beta again\n\nsub/12:x.ts\n3:beta\n',
      { limit: 10, maxLineLength: 500, maxResultChars: 100_000 },
      false
    )
    expect(parsed.matches.map(match => [match.displayPath, match.lineNumber, match.lines.length])).toEqual([
      ['a.txt', 2, 2],
      ['a.txt', 9, 1],
      ['sub/12:x.ts', 3, 1]
    ])
    expect(parsed.matchLimitReached).toBe(false)
  })

  it('命中数到上限就停，并如实报上限', () => {
    const parsed = parseGitGrepOutput('a\n1:x\n2:x\n3:x\n', { limit: 2, maxLineLength: 500, maxResultChars: 100_000 }, false)
    expect(parsed.matches.flatMap(match => match.lines.map(line => line.lineNumber))).toEqual([1, 2])
    expect(parsed.matchLimitReached).toBe(true)
  })

  it('输出被截断：丢掉最后半行，报预算用尽', () => {
    const parsed = parseGitGrepOutput('a\n1:x\n2:半', { limit: 10, maxLineLength: 500, maxResultChars: 100_000 }, true)
    expect(parsed.matches[0].lines.map(line => line.text)).toEqual(['x'])
    expect(parsed.resultBudgetReached).toBe(true)
  })

  it('git 清单只有文件：目录从路径补出来', () => {
    const entries = parseListing('src/a.ts\0src/deep/c.tsx\0', true)
    expect(entries.filter(entry => entry.kind === 'directory').map(entry => entry.relativePath).sort())
      .toEqual(['src', 'src/deep'])
  })
})
