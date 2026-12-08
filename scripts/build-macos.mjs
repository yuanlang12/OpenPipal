#!/usr/bin/env node
/**
 * 打 macOS 包（x64 + arm64）——先把另一架构的 darwin 平台包临时放进 node_modules。
 *
 * 裸跑 `electron-builder --mac` 打出来的 Intel 包**在 Intel Mac 上关键模块加载不了**：npm 只按本机
 * os/cpu 装可选依赖，arm64 机器的 node_modules 里只有 darwin-arm64 的 esbuild / sharp / libvips /
 * canvas / ripgrep，electron-builder 照单全收，x64 DMG 里装的全是 arm64 二进制（2026-09-06 对比两个
 * 架构的 asar 实测；1.1.1 的 x64 包就是这样出去的）。这个脚本在打包前把缺的那套 darwin-<arch>
 * 平台包放进来（做法与 build-windows.mjs 一样：npm pack 拉 tarball 解进 node_modules），打完再拿走；
 * 两套都在时，electron-builder.yml 的 files 用 ${arch} 宏只带本架构那套。
 *
 * 用法：node scripts/build-macos.mjs [--skip-bundle] [其余参数原样交给 electron-builder]
 *   npm run build:local                                                        # 本机装机（默认）：只打 arm64、只出 .app；out/ 是新的就不重编
 *   npm run build:local -- --rebuild                                           # 同上，但不管新旧都重编
 *   npm run build:mac                                                          # 对外发布：两种架构 + DMG → dist/
 *   npm run release:build-macos -- --config.directories.output=../openpipal-mac-builds/1.1.2
 * 输出目录名是版本号时，开打前把同级更旧的版本目录删到只剩最近两个（pruneOldReleaseDirs）。
 * 打完自动做出厂检查：每个架构的 app.asar 必须只带本架构的平台包，随包 rg 必须落成真实文件。
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readHostManifest } from './verify-windows-release.mjs'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const MAC_ARCHES = ['x64', 'arm64']

/** 运行时要用到的、按平台分包的原生依赖。宿主包 → 它在 darwin 上那个 optionalDependency 的名字。 */
export const DARWIN_PLATFORM_PACKAGE_HOSTS = [
  { host: 'esbuild', name: arch => `@esbuild/darwin-${arch}`, why: 'artifact / 设计稿编译（esbuild）' },
  { host: 'sharp', name: arch => `@img/sharp-darwin-${arch}`, why: 'read 工具的图片压缩（sharp）' },
  { host: 'sharp', name: arch => `@img/sharp-libvips-darwin-${arch}`, why: 'sharp 的 libvips 动态库' },
  { host: '@napi-rs/canvas', name: arch => `@napi-rs/canvas-darwin-${arch}`, why: 'pdfjs 渲染 PDF 页面（@napi-rs/canvas）' },
  { host: '@vscode/ripgrep', name: arch => `@vscode/ripgrep-darwin-${arch}`, why: 'OS 沙箱初始化硬查的 rg（sandbox-manager.ts）' },
]

/** electron-builder 给 macOS 解包目录起的名字：x64 不带架构后缀，arm64 带 */
export function macAppDir(outDir, arch) {
  return path.join(outDir, arch === 'x64' ? 'mac' : 'mac-arm64', 'OpenPipal.app')
}

/**
 * 本机装机时不逐个去签的文件。签名这一步原来占打包一多半（2026-11-29 实测 73 秒里 45 秒）：打包器对包里
 * 每个「二进制样子」的文件各跑一次 codesign，一共 742 次，其中 633 次是 Electron 的语言包（.pak），
 * 而且同一批文件顺着框架里的三条软链接（Resources / Libraries / Versions/Current）被走了三遍。
 * 这些不是可执行代码，用不着单独的签名——外层包的签名已经把它们当资源封住了（codesign --verify --deep --strict 照过）。
 * 真正的可执行文件（.node / .dylib / 没有后缀的可执行文件 / 各个 .app 和 .framework）一个不落照签。
 * 只用在本机装机；对外发布的完整流程不带这个参数，照旧全签。
 */
export const LOCAL_SIGN_IGNORE = String.raw`(\.(pak|png|nib|dat|bin|ico|icns|jar|asar|jekyll-metadata)$)|(/Electron Framework\.framework/(Resources|Libraries|Versions/Current)/)`

/** electron-vite 编译吃进去的东西：改了其中任何一个，out/ 就得重编 */
export const BUNDLE_INPUTS = [
  'src', 'resources', 'package.json', 'package-lock.json', 'electron.vite.config.ts',
  'postcss.config.js', 'tailwind.config.js', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json'
]
/** 编译产物，按一次正式编译写出来的先后排 */
export const BUNDLE_OUTPUTS = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html']

function newestFile(target) {
  let stat
  try { stat = fs.statSync(target) } catch { return null }
  if (!stat.isDirectory()) return { file: target, mtimeMs: stat.mtimeMs }
  let newest = null
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === 'node_modules') continue
    const found = newestFile(path.join(target, entry.name))
    if (found && (!newest || found.mtimeMs > newest.mtimeMs)) newest = found
  }
  return newest
}

/**
 * 刚编译过就不再编一遍（本机装机：打包前通常才跑过 electron-vite build，重编白花 16 秒）。
 * 拿不准就判「不新」——装上旧代码比多等 16 秒贵得多（见 debugging-discipline 的「测的是上一次的产物」）：
 *   - 三份产物缺一份 → 不新
 *   - 产物不是「主进程 → preload → 界面」这个先后 → 不新。`npm run dev` 只重写前两份（还是开发模式的），
 *     界面那份留着上一次的；这种 out/ 看着新，其实是半套开发版
 *   - 任何一个输入比最早写出的那份产物新 → 不新
 */
export function bundleFreshness(root = PROJECT_ROOT) {
  const outputs = BUNDLE_OUTPUTS.map(rel => ({ rel, stat: fs.statSync(path.join(root, rel), { throwIfNoEntry: false }) }))
  const missing = outputs.find(output => !output.stat)
  if (missing) return { fresh: false, reason: `没有 ${missing.rel}` }
  for (let i = 1; i < outputs.length; i++) {
    if (outputs[i].stat.mtimeMs < outputs[i - 1].stat.mtimeMs) {
      return { fresh: false, reason: `${outputs[i].rel} 比 ${outputs[i - 1].rel} 旧，不是一次完整的正式编译（跑过 npm run dev？）` }
    }
  }
  const builtAt = outputs[0].stat.mtimeMs
  for (const input of BUNDLE_INPUTS) {
    const newest = newestFile(path.join(root, input))
    if (newest && newest.mtimeMs > builtAt) {
      return { fresh: false, reason: `${path.relative(root, newest.file)} 在上次编译之后改过` }
    }
  }
  return { fresh: true, reason: `out/ 是 ${new Date(builtAt).toLocaleTimeString()} 编的，之后源码没动` }
}

export function parseArgs(argv) {
  const options = { skipBundle: false, builderArgs: [], outDir: 'dist', arches: MAC_ARCHES }
  for (const arg of argv) {
    if (arg === '--skip-bundle') { options.skipBundle = true; continue }
    // 本机装机的快速通道（所有者 2026-11-12 定为默认）：只打 Apple 芯片、只出 .app，不做 DMG 安装镜像
    if (arg === '--local') { options.local = true; continue }
    // 本机装机默认「刚编译过就不重编」；--rebuild 不管新旧都重编
    if (arg === '--rebuild') { options.rebuild = true; continue }
    const output = arg.match(/^(?:--config|-c)\.directories\.output=(.+)$/)
    if (output) options.outDir = output[1]
    options.builderArgs.push(arg)
  }
  // --arm64 / --x64 只打这几种架构（本机装机只要 arm64）。electron-builder.yml 里 mac.target 写死了两种架构，
  // 会和命令行的架构合并、照样两个都打；把 target 换成不带架构的 dmg，命令行的才算数（2026-11-06 用 computeArchToTargetNamesMap 实测）
  if (options.local) {
    options.arches = ['arm64']
    // 时间戳也不要：codesign 要联网找 timestamp.apple.com，这台机上会被代理掐住、一卡几分钟（2026-11-12 又卡了 6 分钟）。
    // 本机自己装用不着可信时间戳（没公证；--verify 照样过），对外发布的完整流程不受影响
    options.builderArgs.push('--arm64', '-c.mac.target=dir', '-c.mac.timestamp=none', `-c.mac.signIgnore=${LOCAL_SIGN_IGNORE}`)
    return options
  }
  const picked = MAC_ARCHES.filter(arch => argv.includes(`--${arch}`))
  if (picked.length > 0 && picked.length < MAC_ARCHES.length) {
    options.arches = picked
    options.builderArgs.push('-c.mac.target=dmg')
  }
  return options
}

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { cwd: PROJECT_ROOT, stdio: 'inherit', ...options })
}

function installDir(name) {
  return path.join(PROJECT_ROOT, 'node_modules', ...name.split('/'))
}

/** 把一个平台包放进 node_modules。返回撤销函数。 */
function stagePlatformPackage(name, version, scratchDir) {
  const spec = `${name}@${version}`
  const tarball = execFileSync('npm', ['pack', spec, '--pack-destination', scratchDir, '--silent'], {
    cwd: PROJECT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']
  }).trim().split('\n').pop()
  const target = installDir(name)
  fs.mkdirSync(target, { recursive: true })
  execFileSync('/usr/bin/tar', ['-xzf', path.join(scratchDir, tarball), '-C', target, '--strip-components=1'], { stdio: 'inherit' })
  console.log(`  + ${spec} → ${path.relative(PROJECT_ROOT, target)}`)
  return () => fs.rmSync(target, { recursive: true, force: true })
}

/** 本机 npm 没装的那些 darwin 平台包（通常是另一架构的），版本由宿主包钉死 */
export function resolveMissingDarwinPackages(arches, readManifest) {
  const missing = []
  for (const spec of DARWIN_PLATFORM_PACKAGE_HOSTS) {
    const manifest = readManifest(spec.host)
    if (!manifest) throw new Error(`读不到 ${spec.host} 的 package.json（node_modules 里没装？），不敢在缺它的情况下打包`)
    for (const arch of arches) {
      const name = spec.name(arch)
      const version = manifest.optionalDependencies?.[name]
      if (!version) throw new Error(`${spec.host}@${manifest.version} 没有 darwin-${arch} 预编译（${name}）——${spec.why}在 Intel/Apple Silicon 之一上会不可用`)
      if (fs.existsSync(installDir(name))) continue
      missing.push({ name, version })
    }
  }
  return missing
}

/** 出厂检查（纯判定，好测）：本架构的平台包在、另一架构的不在 */
export function evaluateMacAsar({ arch, asarEntries, unpackedRgExecutable }) {
  const entries = new Set(asarEntries.map(entry => entry.split('\\').join('/')))
  const findings = []
  const other = MAC_ARCHES.find(candidate => candidate !== arch)
  for (const spec of DARWIN_PLATFORM_PACKAGE_HOSTS) {
    const own = `/node_modules/${spec.name(arch)}`
    const foreign = `/node_modules/${spec.name(other)}`
    if (!entries.has(own)) findings.push(`缺 ${own}（${spec.why}）`)
    if (entries.has(foreign)) findings.push(`混进了另一架构的 ${foreign}`)
  }
  if (!unpackedRgExecutable) findings.push(`随包 rg 没落成 app.asar.unpacked 下的可执行文件（沙箱会降级）`)
  return { arch, verdict: findings.length === 0 ? 'PASS' : 'FAIL', findings }
}

export function inspectMacApp(outDir, arch) {
  const appDir = macAppDir(outDir, arch)
  const asarPath = path.join(appDir, 'Contents', 'Resources', 'app.asar')
  if (!fs.existsSync(asarPath)) return null
  const asar = createRequire(path.join(PROJECT_ROOT, 'package.json'))('@electron/asar')
  const asarEntries = asar.listPackage(asarPath, { isPack: false })
  const rg = path.join(appDir, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', '@vscode', `ripgrep-darwin-${arch}`, 'bin', 'rg')
  let unpackedRgExecutable = false
  try { fs.accessSync(rg, fs.constants.X_OK); unpackedRgExecutable = fs.statSync(rg).isFile() } catch { /* 缺就是缺 */ }
  return evaluateMacAsar({ arch, asarEntries, unpackedRgExecutable })
}

/**
 * 对外发布的包按版本号放在同一个目录下（如 ../openpipal-mac-builds/1.2.3），以前从不清，8 个版本攒了近 3G。
 * 所有者 2026-12-06 定：本机只留最近的，发布包以推到远端仓库的那份为准。输出目录的名字是版本号时，
 * 把同级的旧版本目录删到只剩最近 keep 个（含这次要打的）；本机装机的 dist/ 不是版本号，走不到这里。
 */
export function pruneOldReleaseDirs(outDir, keep = 2) {
  const isVersion = name => /^\d+\.\d+\.\d+$/.test(name)
  const current = path.basename(outDir)
  const parent = path.dirname(outDir)
  if (!isVersion(current) || !fs.existsSync(parent)) return []
  const newestFirst = (a, b) => { const [x, y] = [a, b].map(v => v.split('.').map(Number)); return y[0] - x[0] || y[1] - x[1] || y[2] - x[2] }
  const versions = [...new Set([current, ...fs.readdirSync(parent).filter(isVersion)])].sort(newestFirst)
  const dropped = versions.filter(v => v !== current).slice(keep - 1)
  for (const version of dropped) fs.rmSync(path.join(parent, version), { recursive: true, force: true })
  return dropped
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const outDir = path.resolve(PROJECT_ROOT, options.outDir)
  const dropped = pruneOldReleaseDirs(outDir)
  if (dropped.length) console.log(`== 清掉旧版本的发布包：${dropped.join('、')}（本机只留最近两个版本）`)
  if (!options.skipBundle) {
    const freshness = options.local && !options.rebuild ? bundleFreshness() : { fresh: false, reason: '' }
    if (freshness.fresh) {
      // 只省 electron-vite 那一步。postbuild 拷的那份 wasm 要补上——单跑 electron-vite build 会把 out/main 清空、不带它
      console.log(`== 跳过编译：${freshness.reason}（要强制重编加 --rebuild）`)
      run('npm', ['run', 'postbuild'])
    } else {
      if (freshness.reason) console.log(`== 重新编译：${freshness.reason}`)
      run('npm', ['run', 'build'])
    }
    run('npm', ['run', 'build:acp'])
  }
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-mac-deps-'))
  const undo = []
  try {
    console.log('\n== 放入缺的 darwin 平台包')
    for (const pkg of resolveMissingDarwinPackages(options.arches, host => readHostManifest(PROJECT_ROOT, host))) {
      undo.push(stagePlatformPackage(pkg.name, pkg.version, scratchDir))
    }
    if (undo.length === 0) console.log('  （两套都在，无需放入）')
    run('npx', ['electron-builder', '--mac', ...options.builderArgs])
  } finally {
    for (const revert of undo.reverse()) revert()
    if (undo.length > 0) console.log('== 平台包已撤出 node_modules')
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
  console.log('\n== 出厂检查')
  let failed = false
  let inspected = 0
  for (const arch of options.arches) {
    const report = inspectMacApp(outDir, arch)
    if (!report) continue
    inspected += 1
    console.log(`${report.verdict === 'PASS' ? '✓' : '✗'} darwin-${arch} ${report.verdict}  ${macAppDir(outDir, arch)}`)
    for (const finding of report.findings) console.log(`    ERROR ${finding}`)
    if (report.verdict !== 'PASS') failed = true
  }
  if (inspected === 0) { console.log(`✗ ${outDir} 下一个架构的 OpenPipal.app 都没有`); failed = true }
  return failed ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code)).catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : error)
    process.exit(2)
  })
}
