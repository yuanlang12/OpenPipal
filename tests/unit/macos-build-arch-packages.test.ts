import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DARWIN_PLATFORM_PACKAGE_HOSTS,
  evaluateMacAsar,
  parseArgs,
  LOCAL_SIGN_IGNORE,
  bundleFreshness,
  pruneOldReleaseDirs,
  resolveMissingDarwinPackages,
} from '../../scripts/build-macos.mjs'

// 本机装机只打 arm64（2026-11-06）。electron-builder.yml 写死了 [arm64, x64]，会和命令行的 --arm64 合并、照样两个都打，
// 所以选了单一架构时要把 mac.target 换成不带架构的 dmg；平台包放入和出厂检查也只做选中的架构。
describe('macOS build architecture selection', () => {
  it('不带架构参数：两种都打，不改 target', () => {
    expect(parseArgs([])).toMatchObject({ arches: ['x64', 'arm64'], builderArgs: [] })
  })

  it('--arm64：只打 arm64，target 换成不带架构的 dmg', () => {
    expect(parseArgs(['--arm64'])).toMatchObject({ arches: ['arm64'], builderArgs: ['--arm64', '-c.mac.target=dmg'] })
  })

  it('两种都点名等于不选', () => {
    expect(parseArgs(['--arm64', '--x64'])).toMatchObject({ arches: ['x64', 'arm64'], builderArgs: ['--arm64', '--x64'] })
  })
})

// 1.1.1 的 x64 DMG 里装的全是 arm64 的 esbuild / sharp / canvas（2026-09-06 asar 对比实测），Intel 机器上
// 这些模块加载不了。这里守两件事：缺的那套平台包算得出来（版本由宿主包钉死）、出厂检查认得出"混进另一架构"。
describe('macOS build stages the other architecture and checks the result', () => {
  const manifests: Record<string, { version: string; optionalDependencies: Record<string, string> }> = {
    esbuild: { version: '0.21.5', optionalDependencies: { '@esbuild/darwin-arm64': '0.21.5', '@esbuild/darwin-x64': '0.21.5' } },
    sharp: { version: '0.35.4', optionalDependencies: {
      '@img/sharp-darwin-arm64': '0.35.4', '@img/sharp-darwin-x64': '0.35.4',
      '@img/sharp-libvips-darwin-arm64': '1.2.4', '@img/sharp-libvips-darwin-x64': '1.2.4',
    } },
    '@napi-rs/canvas': { version: '0.1.80', optionalDependencies: { '@napi-rs/canvas-darwin-arm64': '0.1.80', '@napi-rs/canvas-darwin-x64': '0.1.80' } },
    '@vscode/ripgrep': { version: '1.18.0', optionalDependencies: { '@vscode/ripgrep-darwin-arm64': '1.18.0', '@vscode/ripgrep-darwin-x64': '1.18.0' } },
  }

  // 本机 npm 装的是哪套平台包取决于 os/cpu：只有 darwin 主机才能断言"只补另一架构那五个"，
  // Windows CI 上两套都不在、十个全算缺，那不是这条契约要守的
  it.skipIf(process.platform !== 'darwin')('resolves the platform packages the host npm did not install, pinned to the host package version', () => {
    // 本机是 arm64：darwin-arm64 那套已在 node_modules，只该补 x64 的五个
    const missing = resolveMissingDarwinPackages(['x64', 'arm64'], (host: string) => manifests[host])
    const names = missing.map(pkg => pkg.name).sort()
    const expected = DARWIN_PLATFORM_PACKAGE_HOSTS.map(spec => spec.name(process.arch === 'arm64' ? 'x64' : 'arm64')).sort()
    expect(names).toEqual(expected)
    expect(missing.find(pkg => pkg.name === '@img/sharp-libvips-darwin-x64')?.version).toBe('1.2.4')
  })

  it('refuses to build when a host package has no prebuilt binary for one of the two architectures', () => {
    const broken = { ...manifests, '@napi-rs/canvas': { version: '0.1.80', optionalDependencies: { '@napi-rs/canvas-darwin-arm64': '0.1.80' } } }
    expect(() => resolveMissingDarwinPackages(['x64', 'arm64'], (host: string) => broken[host])).toThrow(/darwin-x64/)
  })

  it('fails the factory check when the other architecture leaks in or the own one is missing', () => {
    const own = (arch: string) => DARWIN_PLATFORM_PACKAGE_HOSTS.map(spec => `/node_modules/${spec.name(arch)}`)
    expect(evaluateMacAsar({ arch: 'x64', asarEntries: own('x64'), unpackedRgExecutable: true }).verdict).toBe('PASS')
    const leaked = evaluateMacAsar({ arch: 'x64', asarEntries: [...own('x64'), '/node_modules/@esbuild/darwin-arm64'], unpackedRgExecutable: true })
    expect(leaked.verdict).toBe('FAIL')
    expect(leaked.findings.join('\n')).toMatch(/另一架构.*@esbuild\/darwin-arm64/)
    const missing = evaluateMacAsar({ arch: 'arm64', asarEntries: own('arm64').slice(1), unpackedRgExecutable: true })
    expect(missing.findings.join('\n')).toMatch(/缺 \/node_modules\/@esbuild\/darwin-arm64/)
    expect(evaluateMacAsar({ arch: 'arm64', asarEntries: own('arm64'), unpackedRgExecutable: false }).findings.join('\n')).toMatch(/随包 rg/)
  })
})

// 本机装机为了快，不逐个去签非代码文件（742 次 codesign 里 633 次是语言包）。这条规则要是写宽了，
// 会把真正的可执行文件也漏签——加固运行时下系统拒绝加载，App 一开就崩。两头都钉住。
describe('local packaging skips per-file signing only for non-code files', () => {
  const ignore = new RegExp(LOCAL_SIGN_IGNORE)
  const app = '/x/dist/mac-arm64/OpenPipal.app/Contents'

  it('passes the flag only for --local', () => {
    expect(parseArgs(['--local']).builderArgs).toContain(`-c.mac.signIgnore=${LOCAL_SIGN_IGNORE}`)
    expect(parseArgs([]).builderArgs.join(' ')).not.toContain('signIgnore')
    expect(parseArgs(['--arm64']).builderArgs.join(' ')).not.toContain('signIgnore')
  })

  it('still signs every kind of executable code', () => {
    for (const file of [
      `${app}/MacOS/OpenPipal`,
      `${app}/Frameworks/Electron Framework.framework`,
      `${app}/Frameworks/Electron Framework.framework/Versions/A/Electron Framework`,
      `${app}/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`,
      `${app}/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler`,
      `${app}/Frameworks/OpenPipal Helper (Renderer).app`,
      `${app}/Frameworks/OpenPipal Helper (Renderer).app/Contents/MacOS/OpenPipal Helper (Renderer)`,
      `${app}/Resources/app.asar.unpacked/node_modules/@esbuild/darwin-arm64/bin/esbuild`,
      `${app}/Resources/app.asar.unpacked/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node`,
      `${app}/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg`,
    ]) expect(ignore.test(file), file).toBe(false)
  })

  it('skips data files and the paths that only repeat the framework through symlinks', () => {
    for (const file of [
      `${app}/Frameworks/Electron Framework.framework/Versions/A/Resources/zh_CN.lproj/locale.pak`,
      `${app}/Frameworks/Electron Framework.framework/Versions/A/Resources/icudtl.dat`,
      `${app}/Frameworks/Electron Framework.framework/Versions/Current/Libraries/libffmpeg.dylib`,
      `${app}/Frameworks/Electron Framework.framework/Libraries/libffmpeg.dylib`,
      `${app}/Resources/app.asar`,
      `${app}/Resources/tray/icon.png`,
    ]) expect(ignore.test(file), file).toBe(true)
  })
})

// 本机装机「刚编译过就不重编」。判错的代价不对称：多编一次是 16 秒，少编一次是装上旧代码还以为是新的。
describe('local packaging reuses a fresh bundle and rebuilds whenever in doubt', () => {
  const write = (root: string, rel: string, at: number) => {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, rel)
    fs.utimesSync(file, at, at)
  }
  /** 一次正式编译之后的样子：源码在 t=100，三份产物依次在 200 / 201 / 202 */
  const project = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-fresh-'))
    write(root, 'src/main/index.ts', 100)
    write(root, 'src/renderer/src/App.tsx', 100)
    write(root, 'resources/dc-runtime/support.js', 100)
    write(root, 'package.json', 100)
    write(root, 'package-lock.json', 100)
    write(root, 'out/main/index.js', 200)
    write(root, 'out/preload/index.js', 201)
    write(root, 'out/renderer/index.html', 202)
    return root
  }

  it('reuses the bundle when nothing changed since it was built', () => {
    expect(bundleFreshness(project()).fresh).toBe(true)
  })

  it('rebuilds when any source, bundled resource or the lockfile changed after the build', () => {
    for (const changed of ['src/renderer/src/App.tsx', 'resources/dc-runtime/support.js', 'package-lock.json', 'src/shared/new-file.ts']) {
      const root = project()
      write(root, changed, 300)
      const result = bundleFreshness(root)
      expect(result.fresh, changed).toBe(false)
      expect(result.reason).toContain(changed)
    }
  })

  it('rebuilds when a file changed while the build was still running', () => {
    const root = project()
    write(root, 'src/renderer/src/App.tsx', 200.5) // 主进程那份已经写出，界面那份还没
    expect(bundleFreshness(root).fresh).toBe(false)
  })

  it('rebuilds when an output is missing', () => {
    const root = project()
    fs.rmSync(path.join(root, 'out/renderer/index.html'))
    expect(bundleFreshness(root).fresh).toBe(false)
  })

  it('rebuilds after npm run dev, which rewrites only the main and preload bundles', () => {
    const root = project()
    write(root, 'out/main/index.js', 400)
    write(root, 'out/preload/index.js', 401)
    expect(bundleFreshness(root).fresh).toBe(false)
  })

  it('never skips the compile outside local packaging, and --rebuild forces it', () => {
    expect(parseArgs(['--local', '--rebuild'])).toMatchObject({ local: true, rebuild: true })
    expect(parseArgs(['--local', '--rebuild']).builderArgs).not.toContain('--rebuild')
  })
})

// 发布包按版本号放在仓库外同一个目录里，脚本以前从不清（8 个版本攒了近 3G）。所有者 2026-12-06：本机只留最近的。
describe('开打发布包前清掉旧版本目录', () => {
  const layout = (names: string[]): string => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-release-prune-'))
    for (const name of names) fs.mkdirSync(path.join(parent, name))
    return parent
  }

  it('只留最近两个版本（含这次要打的），按版本号比不按字母', () => {
    const parent = layout(['1.1.4', '1.2.0', '1.2.3', '1.10.0', 'build-1.2.3.log', 'live-installed-1.2.3'])
    expect(pruneOldReleaseDirs(path.join(parent, '1.10.1'))).toEqual(['1.2.3', '1.2.0', '1.1.4'])
    expect(fs.readdirSync(parent).sort()).toEqual(['1.10.0', 'build-1.2.3.log', 'live-installed-1.2.3'])
  })

  it('重打已有的版本：它自己不删', () => {
    const parent = layout(['1.2.1', '1.2.2', '1.2.3'])
    expect(pruneOldReleaseDirs(path.join(parent, '1.2.2'))).toEqual(['1.2.1'])
    expect(fs.readdirSync(parent).sort()).toEqual(['1.2.2', '1.2.3'])
  })

  it('输出目录不是版本号（本机装机的 dist、对照实验的 dist-qa）：什么都不删', () => {
    const parent = layout(['1.2.2', '1.2.3', 'dist'])
    expect(pruneOldReleaseDirs(path.join(parent, 'dist'))).toEqual([])
    expect(fs.readdirSync(parent).sort()).toEqual(['1.2.2', '1.2.3', 'dist'])
  })
})
