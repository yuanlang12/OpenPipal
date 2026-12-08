#!/usr/bin/env node
/**
 * 把官方 SDK 打成两个单文件，放进「做应用」技能的样板里（resources/skills/app-builder/template/vendor/）。
 *
 * Pal 给用户做的应用是一个插件包，要自己带齐依赖才能跑——可 Pal 写它的时候不该、多半也不能去联网装包。
 * 所以把要用的官方库随 App 带着：样板里现成两份，Pal 整个样板拷走就有。
 *
 *   mcp-server.mjs  后端用：McpServer、StdioServerTransport、registerAppTool / registerAppResource、z（zod）
 *                   来自 @modelcontextprotocol/server、@modelcontextprotocol/ext-apps/server、zod
 *   mcp-app.js      界面用：一个普通脚本，挂出全局 McpApps（App 等），由 server 内联进界面的 HTML
 *                   来自 @modelcontextprotocol/ext-apps/app-with-deps
 *   THIRD-PARTY-LICENSES.txt  打进这两个文件的每个包的许可证全文（MIT / Apache-2.0 都要求许可证跟着代码走；
 *                   Pal 把样板拷走做成应用，这份也跟着进应用）
 *
 * 这两份是生成物，提交进仓库（和 resources/dc-runtime/vendor 一样），升级官方 SDK 时重跑这个脚本：
 *
 *   node scripts/build-app-sdk.mjs                 # 临时目录里装指定版本再打
 *   node scripts/build-app-sdk.mjs --from <目录>   # 用一个已经装好这几个包的目录（里面有 node_modules）
 *
 * 官方包不进本仓库的依赖表：它们要 zod 4 和新一版拆开的 SDK，和主进程在用的那套不是一个版本。
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(new URL('..', import.meta.url).pathname)
const OUT = join(ROOT, 'resources', 'skills', 'app-builder', 'template', 'vendor')
const PACKAGES = ['@modelcontextprotocol/ext-apps@2.0.4', '@modelcontextprotocol/server@2.0.0', 'zod@4']

const fromIndex = process.argv.indexOf('--from')
const given = fromIndex >= 0 ? resolve(process.argv[fromIndex + 1]) : null
const source = given ?? mkdtempSync(join(tmpdir(), 'openpipal-app-sdk-'))
if (!given) {
  console.log(`装到临时目录 ${source}：${PACKAGES.join(' ')}`)
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', source, ...PACKAGES], { stdio: 'inherit' })
}

const versionOf = (name) => JSON.parse(readFileSync(join(source, 'node_modules', name, 'package.json'), 'utf8')).version
const stamp = ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/server', 'zod'].map((name) => `${name}@${versionOf(name)}`).join(', ')
const banner = `/* 生成物，别手改：scripts/build-app-sdk.mjs 打自 ${stamp}（MIT / Apache-2.0，见各包 LICENSE） */`

const entries = join(source, '.openpipal-entries')
mkdirSync(entries, { recursive: true })
mkdirSync(OUT, { recursive: true })
writeFileSync(join(entries, 'server.mjs'), [
  "export { McpServer } from '@modelcontextprotocol/server'",
  "export { StdioServerTransport } from '@modelcontextprotocol/server/stdio'",
  "export { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'",
  "export { z } from 'zod'"
].join('\n'))
writeFileSync(join(entries, 'app.mjs'), "export * from '@modelcontextprotocol/ext-apps/app-with-deps'\n")

const common = { bundle: true, metafile: true, absWorkingDir: source, nodePaths: [join(source, 'node_modules')], legalComments: 'none', banner: { js: `${banner}\n/* 许可证全文见同目录 THIRD-PARTY-LICENSES.txt */` }, logLevel: 'warning' }
const serverBuild = await build({ ...common, entryPoints: [join(entries, 'server.mjs')], outfile: join(OUT, 'mcp-server.mjs'), platform: 'node', format: 'esm', target: 'node20', minify: true })
// 界面那份是普通脚本（不是 module）：应用界面的 CSP 只放内联脚本，import 不了外面的文件，由 server 把它整段内联进 HTML
const appBuild = await build({ ...common, entryPoints: [join(entries, 'app.mjs')], outfile: join(OUT, 'mcp-app.js'), platform: 'browser', format: 'iife', globalName: 'McpApps', target: 'es2022', minify: true })

// 真正打进去了哪些包（按 esbuild 记下的输入文件算，不靠猜），把它们各自的许可证全文收成一份
const bundled = new Set()
for (const input of [...Object.keys(serverBuild.metafile.inputs), ...Object.keys(appBuild.metafile.inputs)]) {
  const match = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)
  if (match) bundled.add(match[match.length - 1].slice('node_modules/'.length, -1))
}
const sections = []
for (const name of [...bundled].sort()) {
  const dir = join(source, 'node_modules', name)
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const licenseFile = readdirSync(dir).find((file) => /^licen[sc]e(\.|$)/i.test(file))
  if (!licenseFile) throw new Error(`${name} 的包里没有许可证文件：不能就这样打进去，先查清楚它的许可证`)
  const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url || ''
  sections.push(`${'='.repeat(78)}\n${name}@${meta.version}\nLicense: ${meta.license}\n${repo ? `Source: ${repo}\n` : ''}${'='.repeat(78)}\n\n${readFileSync(join(dir, licenseFile), 'utf8').trim()}\n`)
}
writeFileSync(join(OUT, 'THIRD-PARTY-LICENSES.txt'),
  `mcp-server.mjs and mcp-app.js in this directory are bundles of the following open-source packages.\n` +
  `They are redistributed unmodified (bundled and minified by esbuild; see scripts/build-app-sdk.mjs in the OpenPipal repository).\n\n` +
  sections.join('\n'))

rmSync(entries, { recursive: true, force: true })
if (!given) rmSync(source, { recursive: true, force: true })
for (const file of ['mcp-server.mjs', 'mcp-app.js']) {
  const bytes = readFileSync(join(OUT, file))
  console.log(`${file}  ${(bytes.length / 1024).toFixed(0)} KB  sha256 ${createHash('sha256').update(bytes).digest('hex')}`)
}
console.log(`打进去的包：${[...bundled].sort().join(', ')}`)
console.log(`写到 ${OUT}（${stamp}）`)
