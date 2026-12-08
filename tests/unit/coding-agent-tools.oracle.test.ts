/**
 * Oracle tests: the read / write / edit / bash the model now gets (Pi coding
 * agent's tools bound to an OpenPipal ExecutionEnv) against the pi-agent-core
 * 0.84.4 harness tools they replace, on the same files and commands.
 *
 * What the model sees must not change: names, descriptions, schemas, result
 * text, error text, edit's details.diff (shown to users) and truncation
 * notices. Known, deliberate differences are asserted as such (bottom block)
 * so they stay visible instead of hiding in a tolerance.
 *
 * The old library is the dev-only alias `pi-agent-core-0844` (npm:@earendil-works/pi-agent-core@0.84.4);
 * without it the suite skips itself.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/sandbox-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/sandbox-manager')>()),
  isSandboxed: () => false
}))

const legacy = await import('pi-agent-core-0844').catch(() => ({})) as Record<string, any>
const legacyNode = await import('pi-agent-core-0844/node').catch(() => ({})) as Record<string, any>
const hasHarness = typeof legacy.createReadTool === 'function' && typeof legacyNode.NodeExecutionEnv === 'function'

const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { processPiCoreReadImage } = await import('../../src/main/agent-runtime/pi-core-read-image')
const {
  OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS,
  OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS
} = await import('../../src/main/openpipal-execution-env')

type Result = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: any }
type Outcome = { ok: true; result: Result } | { ok: false; message: string }

let root: string
let oldTools: Record<string, any>
let newTools: Record<string, any>
let disposeNew: () => Promise<void>

/**
 * What the model gets from one call. A thrown error and a result with `isError` reach the model the
 * same way (its text, marked as an error); `structuredContent` (Pi 1.5, for programmatic callers) never does.
 */
async function run(tool: any, params: Record<string, unknown>, context?: unknown): Promise<Outcome> {
  try {
    const prepared = tool.prepareArguments ? tool.prepareArguments(structuredClone(params)) : params
    const { structuredContent: _forPrograms, isError, ...result } = await tool.execute('call', prepared, undefined, undefined, context)
    if (isError) return { ok: false, message: result.content.map((block: { text?: string }) => block.text ?? '').join('') }
    return { ok: true, result }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

const oldRun = (name: string, params: Record<string, unknown>) =>
  run(oldTools[name], params, { env: new legacyNode.NodeExecutionEnv({ cwd: root }) })
const newRun = (name: string, params: Record<string, unknown>) => run(newTools[name], params)

function file(relative: string, content: string | Buffer): string {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

/** Run the same edit on two copies of a file and compare outcome and resulting bytes. */
async function editBoth(original: string | Buffer, params: Record<string, unknown>) {
  file('edit-old.txt', original)
  file('edit-new.txt', original)
  const oldOutcome = await oldRun('edit', { ...params, path: 'edit-old.txt' })
  const newOutcome = await newRun('edit', { ...params, path: 'edit-new.txt' })
  const normalize = (outcome: Outcome) => JSON.parse(JSON.stringify(outcome).replaceAll('edit-old.txt', 'X').replaceAll('edit-new.txt', 'X'))
  return {
    oldOutcome: normalize(oldOutcome),
    newOutcome: normalize(newOutcome),
    oldBytes: fs.readFileSync(path.join(root, 'edit-old.txt')),
    newBytes: fs.readFileSync(path.join(root, 'edit-new.txt'))
  }
}

/** Full-output temp paths differ by design (name and directory); everything else must match. */
function withoutFullOutputPath(outcome: Outcome): unknown {
  return JSON.parse(JSON.stringify(outcome)
    .replace(/Full output: [^\]"]+/g, 'Full output: <path>')
    .replace(/"fullOutputPath":"[^"]*"/g, '"fullOutputPath":"<path>"'))
}

describe.skipIf(!hasHarness)('read / write / edit / bash vs the pi-agent-core 0.84.4 harness tools (oracle)', () => {
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-tools-oracle-')))
    oldTools = {
      read: legacy.createReadTool({ imageProcessor: processPiCoreReadImage }),
      write: legacy.createWriteTool(),
      edit: legacy.createEditTool(),
      bash: legacy.createBashTool()
    }
    const bundle = buildPiCoreExecutionTools(root)
    newTools = Object.fromEntries(bundle.tools.map((tool) => [tool.name, tool]))
    disposeNew = bundle.dispose
  })
  afterAll(async () => {
    await disposeNew()
    fs.rmSync(root, { recursive: true, force: true })
  })

  describe('what the model is told', () => {
    it('read / write / edit: same name, label, description and schema', () => {
      for (const name of ['read', 'write', 'edit']) {
        expect(newTools[name].name, name).toBe(oldTools[name].name)
        expect(newTools[name].label, name).toBe(oldTools[name].label)
        expect(newTools[name].description, name).toBe(oldTools[name].description)
        expect(JSON.stringify(newTools[name].parameters), name).toBe(JSON.stringify(oldTools[name].parameters))
      }
      expect(typeof newTools.edit.prepareArguments).toBe('function')
    })

    it('bash: the same OpenPipal timeout wording and schema as before', () => {
      // 末尾另加了一句"下载被代理挡回 403 怎么办"（产品自己的话，不在对照范围内）
      const base = oldTools.bash.description.replace(
        'Optionally provide a timeout in seconds.',
        `The default timeout is ${OPENPIPAL_DEFAULT_SHELL_TIMEOUT_SECONDS} seconds and the maximum is ${OPENPIPAL_MAX_SHELL_TIMEOUT_SECONDS} seconds.`
      )
      expect(newTools.bash.description.startsWith(base)).toBe(true)
      expect(newTools.bash.description.slice(base.length)).toContain('proxy 403')
      expect(JSON.stringify(newTools.bash.parameters)).toBe(JSON.stringify(oldTools.bash.parameters))
    })

    it('every execution tool runs sequentially', () => {
      for (const tool of Object.values(newTools)) expect(tool.executionMode, tool.name).toBe('sequential')
    })
  })

  describe('read', () => {
    const lines = (count: number, prefix = 'line') => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join('\n')

    it.each([
      ['whole small file', 'small.txt', 'alpha\nbeta\ngamma\n', {}, 'alpha\nbeta\ngamma\n'],
      ['offset', 'small.txt', 'alpha\nbeta\ngamma\n', { offset: 2 }, 'beta\ngamma'],
      ['limit with lines left (continuation notice)', 'many.txt', lines(50), { offset: 10, limit: 5 }, '[36 more lines in file. Use offset=15 to continue.]'],
      ['line-count truncation notice', 'long.txt', lines(3000), {}, '[Showing lines 1-2000 of 3000. Use offset=2001 to continue.]'],
      ['byte truncation notice', 'wide.txt', lines(800, 'x'.repeat(120)), {}, '(50.0KB limit). Use offset='],
      ['first line over the byte limit', 'one-huge-line.txt', 'y'.repeat(60 * 1024), {}, "Use bash: sed -n '1p' one-huge-line.txt"],
      ['offset past the end', 'small.txt', 'alpha\nbeta\ngamma\n', { offset: 99 }, 'Offset 99 is beyond end of file (4 lines total)'],
      ['CRLF and non-ASCII', 'crlf.txt', '中文一行\r\n第二行\r\n', {}, '第二行']
    ])('%s', async (_label, name, content, extra, expected) => {
      file(name, content)
      const params = { path: name, ...extra }
      const outcome = await newRun('read', params)
      expect(JSON.stringify(outcome)).toContain(JSON.stringify(expected).slice(1, -1))
      expect(outcome).toEqual(await oldRun('read', params))
    })

    it('a leading UTF-8 BOM is not part of the text', async () => {
      file('bom.txt', Buffer.from('\uFEFFhello\n', 'utf8'))
      const outcome = await newRun('read', { path: 'bom.txt' })
      expect(outcome.ok && outcome.result.content[0].text).toBe('hello\n')
      expect(outcome).toEqual(await oldRun('read', { path: 'bom.txt' }))
    })

    it('missing file: same error', async () => {
      expect(await newRun('read', { path: 'nope/missing.txt' })).toEqual(await oldRun('read', { path: 'nope/missing.txt' }))
    })

    it('macOS screenshot names (narrow no-break space before AM) resolve the same', async () => {
      file('Screenshot 2026-11-05 at 9.41.07\u202FAM.txt', 'found\n')
      const params = { path: 'Screenshot 2026-11-05 at 9.41.07 AM.txt' }
      const outcome = await newRun('read', params)
      expect(outcome).toEqual(await oldRun('read', params))
      expect(outcome.ok).toBe(true)
    })

    it('images go through OpenPipal\'s processor with the same envelope', async () => {
      const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
        '1f15c4890000000d49444154789c6360f8cfc0f01f0005000201a5a2c8a40000000049454e44ae426082', 'hex')
      file('dot.png', png)
      const outcome = await newRun('read', { path: 'dot.png' })
      expect(outcome).toEqual(await oldRun('read', { path: 'dot.png' }))
      expect(outcome.ok && outcome.result.content.map((block) => block.type)).toEqual(['text', 'image'])
    })
  })

  describe('write', () => {
    it('same bytes, parents created; the message drops the old "N bytes" (it counted UTF-16 units)', async () => {
      const content = 'hello 世界\n'
      const oldOutcome = await oldRun('write', { path: 'w-old/deep/a.txt', content })
      const newOutcome = await newRun('write', { path: 'w-new/deep/a.txt', content })
      expect(oldOutcome.ok && oldOutcome.result.content[0].text).toBe('Successfully wrote 9 bytes to w-old/deep/a.txt')
      expect(newOutcome.ok && newOutcome.result.content[0].text).toBe('Successfully wrote to w-new/deep/a.txt')
      expect(fs.readFileSync(path.join(root, 'w-new/deep/a.txt'), 'utf8')).toBe(content)
    })
  })

  describe('edit', () => {
    it('success: same text, details.diff / patch / firstChangedLine, same bytes', async () => {
      const original = Array.from({ length: 30 }, (_, index) => `const v${index} = ${index}`).join('\n') + '\n'
      const both = await editBoth(original, { edits: [
        { oldText: 'const v3 = 3', newText: 'const v3 = 33' },
        { oldText: 'const v20 = 20', newText: 'const v20 = 2000\nconst extra = true' }
      ] })
      expect(both.newOutcome).toEqual(both.oldOutcome)
      expect(both.newOutcome.result.details.diff).toContain('2000')
      expect(both.newBytes.equals(both.oldBytes)).toBe(true)
    })

    it.each([
      ['no match', { edits: [{ oldText: 'not in file', newText: 'x' }] }],
      ['multiple matches', { edits: [{ oldText: 'dup', newText: 'x' }] }],
      ['overlapping edits', { edits: [{ oldText: 'dup line', newText: 'a' }, { oldText: 'line', newText: 'b' }] }],
      ['empty edits', { edits: [] }]
    ])('%s: same error text', async (_label, params) => {
      const both = await editBoth('dup line\ndup line\n', params)
      expect(both.newOutcome.ok).toBe(false)
      expect(both.newOutcome).toEqual(both.oldOutcome)
    })

    it('BOM and CRLF are preserved the same way', async () => {
      const both = await editBoth(Buffer.from('\uFEFFfirst\r\nsecond\r\n', 'utf8'), { edits: [{ oldText: 'second', newText: 'SECOND' }] })
      expect(both.newOutcome).toEqual(both.oldOutcome)
      expect(both.newBytes.equals(both.oldBytes)).toBe(true)
    })

    it('argument repair (edits as a JSON string, top-level oldText/newText) is the same', async () => {
      for (const params of [
        { edits: JSON.stringify([{ oldText: 'b', newText: 'B' }]) },
        { oldText: 'b', newText: 'B' }
      ]) {
        const both = await editBoth('a\nb\nc\n', params)
        expect(both.newOutcome).toEqual(both.oldOutcome)
        expect(both.newBytes.equals(both.oldBytes)).toBe(true)
      }
    })

    it('missing file: same "Could not edit file … Error code: not_found."', async () => {
      const oldOutcome = await oldRun('edit', { path: 'missing.txt', edits: [{ oldText: 'a', newText: 'b' }] })
      const newOutcome = await newRun('edit', { path: 'missing.txt', edits: [{ oldText: 'a', newText: 'b' }] })
      expect(newOutcome).toEqual(oldOutcome)
    })
  })

  describe('bash', () => {
    it.each([
      ['plain output', "printf 'one\\ntwo\\n'", 'one\ntwo'],
      ['stdout and stderr', "printf 'out\\n'; printf 'err\\n' 1>&2", 'err'],
      ['no output', 'true', '(no output)'],
      ['non-zero exit wording', "printf 'partial\\n'; exit 3", 'Command exited with code 3'],
      ['line-count truncation notice', 'seq 1 3000', '[Showing lines 1001-3000 of 3000.'],
      ['byte truncation notice', "for i in $(seq 1 1200); do printf '%060d\\n' $i; done", '(50.0KB limit)'],
      ['partial last line notice', "head -c 70000 /dev/zero | tr '\\0' z", '[Showing last 50.0KB of line 1']
    ])('%s', async (_label, command, expected) => {
      const params = { command, timeout: 30 }
      const outcome = await newRun('bash', params)
      expect(JSON.stringify(outcome)).toContain(JSON.stringify(expected).slice(1, -1))
      expect(withoutFullOutputPath(outcome)).toEqual(withoutFullOutputPath(await oldRun('bash', params)))
    })

    // 有意和 0.84.4 不同：旧版只删 ESC，留下 `[31m` 给模型和界面；现在颜色码整段去掉（2026-11-06）
    it('control characters, ANSI colour and carriage returns', async () => {
      const params = { command: "printf 'a\\033[31mred\\033[0m\\rb\\x01c\\n'", timeout: 30 }
      expect(JSON.stringify(await newRun('bash', params))).toContain('aredbc')
      expect(JSON.stringify(await oldRun('bash', params))).toContain('a[31mred[0mbc')
    })

    it('timeout wording', async () => {
      const params = { command: 'sleep 5', timeout: 1 }
      expect(await newRun('bash', params)).toEqual(await oldRun('bash', params))
    })

    it('a truncated run still leaves the whole output in the file it names', async () => {
      const outcome = await newRun('bash', { command: 'seq 1 3000', timeout: 30 })
      const fullOutputPath = outcome.ok ? outcome.result.details?.fullOutputPath : undefined
      expect(fs.readFileSync(fullOutputPath, 'utf8').trimEnd().split('\n')).toHaveLength(3000)
    })
  })

  describe('known differences (deliberate, kept visible)', () => {
    it('edit on a directory: "Error: Path is not a file" instead of "Path is not a file"', async () => {
      fs.mkdirSync(path.join(root, 'a-dir'), { recursive: true })
      const params = { path: 'a-dir', edits: [{ oldText: 'a', newText: 'b' }] }
      expect(await oldRun('edit', params)).toEqual({ ok: false, message: 'Could not edit file: a-dir. Path is not a file.' })
      expect(await newRun('edit', params)).toEqual({ ok: false, message: 'Could not edit file: a-dir. Error: Path is not a file.' })
    })
  })
})

// Not oracle comparisons, so they outlive the harness.
describe('read without the harness to compare against', () => {
  it('drops a leading UTF-8 BOM from the text, as the harness did', async () => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-read-bom-')))
    const bundle = buildPiCoreExecutionTools(cwd)
    try {
      fs.writeFileSync(path.join(cwd, 'bom.txt'), Buffer.from('\uFEFFhello\n', 'utf8'))
      const read = bundle.tools.find((tool) => tool.name === 'read')!
      const outcome = await run(read, { path: 'bom.txt' })
      expect(outcome.ok && outcome.result.content[0].text).toBe('hello\n')
    } finally {
      await bundle.dispose()
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})

// Cloud mode keeps this file on this computer by its name (isHostToolOutputFile), so the name must hold.
describe('bash full-output file', () => {
  it('is pi-bash-<hex>.log directly in the system temp dir (the harness used tmp-*/bash-<uuid>.log)', async () => {
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-bash-output-')))
    const bundle = buildPiCoreExecutionTools(cwd)
    try {
      const bash = bundle.tools.find((tool) => tool.name === 'bash')!
      const outcome = await run(bash, { command: 'seq 1 3000', timeout: 30 })
      const fullOutputPath = outcome.ok ? outcome.result.details?.fullOutputPath : undefined
      expect(path.dirname(fullOutputPath)).toBe(os.tmpdir())
      expect(path.basename(fullOutputPath)).toMatch(/^pi-bash-[0-9a-f]+\.log$/)
      const { isHostToolOutputFile } = await import('../../src/main/cloud-computer-env')
      expect(isHostToolOutputFile(fullOutputPath)).toBe(true)
    } finally {
      await bundle.dispose()
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
