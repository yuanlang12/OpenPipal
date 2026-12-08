import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// 数据根指到一个空的临时目录：查"标了 builtin 的服务商"要读设置，不能读到这台机器上真的那份
process.env.OPENPIPAL_ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'op-cloud-host-home-'))
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPreferredSystemLanguages: () => ['zh-CN'] } }))
// env.ts 一加载就会读仓库里的 .env（内置 key）：单测里换成只有名字的那份，值从 stubEnv 来
vi.mock('../../src/main/env', () => ({ ENV: { OPENAI_API_KEY: '', TAVILY_API_KEY: '', REALTIME_API_KEY: '', OPENAI_MODEL: '' } }))

const { packAppBundle, installScript } = await import('../../src/main/cloud-team-host')
const { getCloudHostsPath, getCredentialReadDenyPaths } = await import('../../src/main/credential-paths')

const dirs: string[] = []
function fakeApp(extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'op-cloud-bundle-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'out', 'main'), { recursive: true })
  mkdirSync(join(dir, 'resources'), { recursive: true })
  writeFileSync(join(dir, 'out', 'main', 'index.js'), 'console.log("main")\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { electron: '43.3.0' } }))
  writeFileSync(join(dir, 'package-lock.json'), '{}')
  for (const [rel, content] of Object.entries(extra)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('搬上云的包：内置 key 不出这台机器', () => {
  it('正常的构建打得出包', async () => {
    const bundle = await packAppBundle(fakeApp())
    expect(bundle.length).toBeGreaterThan(100)
    expect(bundle.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b])) // gzip
  })

  it('包里有内置服务 key 的值就不打', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-builtin-secret-value-123456')
    await expect(packAppBundle(fakeApp({ 'out/main/chunk.js': 'const k = "sk-builtin-secret-value-123456"' }))).rejects.toThrow('out/main/chunk.js')
  })

  it('有 dotenv / 私钥文件就不打', async () => {
    await expect(packAppBundle(fakeApp({ 'resources/.env': 'X=1' }))).rejects.toThrow('resources/.env')
    await expect(packAppBundle(fakeApp({ 'resources/id_ed25519': 'k' }))).rejects.toThrow('id_ed25519')
  })

  it('不是构建好的仓库（装好的 App）就说清楚', async () => {
    const dir = fakeApp()
    rmSync(join(dir, 'package-lock.json'))
    await expect(packAppBundle(dir)).rejects.toThrow('Linux 版的包')
  })
})

describe('云上的安装脚本', () => {
  it('Node 从 npm 源取、依赖的安装脚本不跑、Electron 版本跟着本机', () => {
    const script = installScript('43.3.0')
    expect(script).toContain('registry.npmjs.org/node-linux-x64')
    expect(script).not.toContain('nodejs.org')
    expect(script).toContain('npm ci --omit=dev --legacy-peer-deps --ignore-scripts')
    expect(script).toContain('electron@43.3.0')
    expect(script).toContain('(cd node_modules/electron && node install.js)')
    expect(script.trim().endsWith('echo INSTALL_OK')).toBe(true)
  })
})

it('口令记录进了凭据拒读写名单', () => {
  expect(getCredentialReadDenyPaths()).toContain(getCloudHostsPath())
})
