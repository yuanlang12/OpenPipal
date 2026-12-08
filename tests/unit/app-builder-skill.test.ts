/**
 * 「做应用」技能随带的东西（resources/skills/app-builder/）：样板自己过得了自检、两个脚本说得出问题、
 * 技能里点名的文件都在。脚本是给模型在命令行里跑的，这里就照那样真跑（子进程，不带任何依赖）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const SKILL = path.join(__dirname, '..', '..', 'resources', 'skills', 'app-builder')
const TEMPLATE = path.join(SKILL, 'template')
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-app-skill-')))
afterAll(() => fs.rmSync(WORK, { recursive: true, force: true }))

const run = (script: string, args: string[]): { code: number; out: string } => {
  const result = spawnSync(process.execPath, [path.join(SKILL, 'scripts', script), ...args], { encoding: 'utf8', timeout: 30_000 })
  return { code: result.status ?? -1, out: `${result.stdout}${result.stderr}` }
}
/** 拷一份样板出来改 */
function copyOf(name: string, edit: (dir: string) => void = () => undefined): string {
  const dir = path.join(WORK, name)
  fs.cpSync(TEMPLATE, dir, { recursive: true })
  edit(dir)
  return dir
}
const replaceIn = (file: string, from: string, to: string): void => {
  const source = fs.readFileSync(file, 'utf8')
  expect(source, `样板里找不到要换的那一段：${from}`).toContain(from)
  fs.writeFileSync(file, source.replace(from, to))
}

describe('技能本身', () => {
  const skill = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8')

  it('每个 Pal 都看得见（agent-scope: all），说明里讲了什么时候用', () => {
    expect(skill).toMatch(/^---\nname: app-builder\ndescription: .*应用.*\n/)
    expect(skill).toMatch(/metadata:\n(?: {2}.*\n)* {2}agent-scope: all\n/)
  })

  it('技能里点名的文件都在', () => {
    for (const rel of ['template/server.mjs', 'template/ui.html', 'template/plugin.json', 'template/mcp.json',
      'template/vendor/mcp-server.mjs', 'template/vendor/mcp-app.js', 'template/vendor/app-icon.mjs', 'template/vendor/THIRD-PARTY-LICENSES.txt',
      'scripts/check.mjs', 'scripts/preview.mjs', 'scripts/backend.mjs', 'references/host-api.md', 'references/pal-example.md']) {
      expect(fs.existsSync(path.join(SKILL, rel)), rel).toBe(true)
    }
    for (const link of skill.match(/\]\((references\/[^)]+)\)/g) ?? []) {
      expect(fs.existsSync(path.join(SKILL, link.slice(2, -1))), link).toBe(true)
    }
    for (const script of ['scripts/check.mjs', 'scripts/preview.mjs']) expect(skill).toContain(script)
  })

  it('不叫模型做会把用户叫过来的事：明说别 rm -r；样板默认不带 Pal（带不带看 agents/ 里有没有文件，不用删东西）', () => {
    expect(skill).toContain('任何时候都别 `rm -r`')
    expect(fs.existsSync(path.join(TEMPLATE, 'agents'))).toBe(false)
  })

  it('打进样板的官方库：许可证全文跟着走，四个包都在', () => {
    const licenses = fs.readFileSync(path.join(TEMPLATE, 'vendor', 'THIRD-PARTY-LICENSES.txt'), 'utf8')
    for (const name of ['@modelcontextprotocol/ext-apps@', '@modelcontextprotocol/server@', '@modelcontextprotocol/core@', 'zod@']) {
      expect(licenses).toContain(name)
    }
    expect(licenses).toContain('Apache License')
    expect(licenses).toContain('MIT License')
  })
})

describe('自检脚本 check.mjs', () => {
  it('样板原样：没有要改的；只提醒名字还是样板的', () => {
    const { code, out } = run('check.mjs', [TEMPLATE])
    expect(out).toContain('可以交给用户了')
    expect(out).toContain('工具 4 个：open、add_item、set_done、clear_done')
    expect(out).toContain('包名还是样板的 my-app')
    expect(out).not.toContain('✗')
    expect(code).toBe(0)
  })

  it('带了 Pal（包里有 agents/）但没在这个 App 里跑：照样过，只是没有 ask_pal（宿主没把 Pal 交过来）', () => {
    const dir = copyOf('with-pal', pkg => {
      fs.mkdirSync(path.join(pkg, 'agents'))
      fs.copyFileSync(path.join(SKILL, 'references', 'pal-example.md'), path.join(pkg, 'agents', 'helper.md'))
    })
    const { code, out } = run('check.mjs', [dir])
    expect(code, out).toBe(0)
  })

  it('会让它「装上了打不开 / 点了没反应」的毛病一条条说得出来', () => {
    const dir = copyOf('broken', pkg => {
      const ui = path.join(pkg, 'ui.html')
      const server = path.join(pkg, 'server.mjs')
      replaceIn(ui, 'const note = text =>', "const saved = localStorage.getItem('x')\nconst note = text =>")
      replaceIn(ui, "$('clear').onclick = () => void call('clear_done')", "$('clear').onclick = () => { void call('clear_done'")
      replaceIn(ui, '<main>', '<main><img src="https://example.com/a.png"><script>fetch("https://example.com/api")</script>')
      // 入口工具带了必填参数；会删数据的没标
      replaceIn(server, "annotations: { readOnlyHint: true },\n  _meta: { ui: { resourceUri: VIEW_URI }, 'openai/ui'",
        "inputSchema: z.object({ list: z.string() }),\n  annotations: { readOnlyHint: true },\n  _meta: { ui: { resourceUri: VIEW_URI }, 'openai/ui'")
      replaceIn(server, 'annotations: { readOnlyHint: false, destructiveHint: true },', 'annotations: { readOnlyHint: false },')
    })
    const { code, out } = run('check.mjs', [dir])
    expect(code).toBe(1)
    expect(out).toContain('入口工具 open 有必填参数（list）')
    expect(out).toContain('localStorage')
    expect(out).toContain('界面里的脚本有语法错')
    expect(out).toContain('界面引了外面的资源')
    expect(out).toContain('界面里有联网的代码')
    expect(out).toContain('工具 clear_done 看着会删除 / 覆盖数据，但没标 destructiveHint: true')
  })

  it('后端一启动就崩：把它自己报的错带出来（好照着改）', () => {
    const dir = copyOf('crash', pkg => fs.writeFileSync(path.join(pkg, 'server.mjs'), "import './nope.mjs'\n"))
    const { code, out } = run('check.mjs', [dir])
    expect(code).toBe(1)
    expect(out).toContain('后端一启动就退出了')
    expect(out).toContain('ERR_MODULE_NOT_FOUND')
  })

  it('--call：把点名的工具回的数据打出来；数据写在临时目录，包里不留东西', () => {
    const dir = copyOf('calls')
    const before = fs.readdirSync(dir).sort()
    const { code, out } = run('check.mjs', [dir, '--call', 'add_item', '{"text":"买牛奶"}', '--call', 'set_done', '{"id":1,"done":true}'])
    expect(code, out).toBe(0)
    expect(out).toContain('── add_item {"text":"买牛奶"} ──')
    expect(out).toMatch(/"text": "买牛奶",\s+"done": true/)
    expect(fs.readdirSync(dir).sort()).toEqual(before)
  })

  // 真模型实录：看板的名单 8 千多字只打出开头，模型看不全，就自己另写脚本起后端、建数据目录，最后 rm -rf 把用户叫了过来
  it('--call 回的数据太长：只打开头，完整的存进系统临时目录并说在哪——不用另写脚本去看', () => {
    const dir = copyOf('long')
    const before = fs.readdirSync(dir).sort()
    const calls = Array.from({ length: 20 }, (_, i) => ['--call', 'add_item', JSON.stringify({ text: `第 ${i} 项 ${'很长'.repeat(90)}` })]).flat()
    const { code, out } = run('check.mjs', [dir, ...calls])
    expect(code, out).toBe(0)
    const full = out.match(/只显示开头。完整的在 (.+?\.json)）/g)?.at(-1)?.match(/完整的在 (.+?\.json)）/)?.[1]
    expect(full, out.slice(-600)).toBeTruthy()
    expect(full!.startsWith(dir)).toBe(false)
    expect(JSON.parse(fs.readFileSync(full!, 'utf8')).items).toHaveLength(20)
    expect(fs.readdirSync(dir).sort()).toEqual(before)
  })
})

describe('预览脚本 preview.mjs', () => {
  it('用后端的真数据生成一张能单独打开的预览页：打开时的数据、录下来的调用都在里面，官方库的 App 换成了替身', () => {
    const dir = copyOf('preview')
    const { code, out } = run('preview.mjs', [dir, '--seed', 'add_item', '{"text":"买牛奶"}', '--call', 'set_done', '{"id":1,"done":true}'])
    expect(code, out).toBe(0)
    const file = path.join(dir, '.preview.html')
    expect(out).toContain(file)
    const html = fs.readFileSync(file, 'utf8')
    // 界面原样在；替身接在官方库后面；--seed 加的那一项在打开时的数据里，--call 的那一次录上了
    expect(html).toContain('<h1>我的清单</h1>')
    expect(html.indexOf('McpApps = Object.assign({}, McpApps, { App: App })')).toBeGreaterThan(html.indexOf('var McpApps='))
    expect(html).toContain('"text":"买牛奶","done":false')
    expect(html).toContain('set_done {\\"done\\":true,\\"id\\":1}')
    // 除了这一个点开头的文件，包里没有多东西（装的时候点开头的不带）
    expect(fs.readdirSync(dir).filter(name => !fs.existsSync(path.join(TEMPLATE, name)))).toEqual(['.preview.html'])
  })

  it('出问题时说得清，而且不留后端进程', () => {
    const dir = copyOf('preview-bad')
    const { code, out } = run('preview.mjs', [dir, '--call', 'no_such_tool'])
    // 没有的工具：录下来的是一条报错，预览照样生成（界面会显示出错的样子）
    expect(code, out).toBe(0)
    expect(out).toContain('回的是报错')
    const broken = run('preview.mjs', [dir, '--call', 'add_item', '{不是 JSON'])
    expect(broken.code).toBe(1)
    expect(broken.out).toContain('不是合法的 JSON')
    const left = (() => { try { return execFileSync('pgrep', ['-f', path.join(dir, 'server.mjs')], { encoding: 'utf8' }).trim() } catch { return '' } })()
    expect(left).toBe('')
  })
})
