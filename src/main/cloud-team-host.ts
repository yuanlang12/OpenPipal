/**
 * 把一个团队搬到云端电脑上跑、再搬回本机（设计稿 team-collaboration-design.md §12 第 3 段第 3 步）。
 *
 * 搬过去：本机这个团队停下 → 打包（team-transfer.ts）→ 开一台 E2B 桌面机 → 传这台 Mac 上的构建、装好运行要的东西
 * → 写云端的设置和远程口令 → 团队包解进去 → 在机器的桌面里起 App → 等公开地址上的远程端口答应。
 * 主人拿着地址和口令就能从浏览器 / 手机进去。"在不在云端电脑上"记在 cloud-hosts-store.ts（本机这份因此一直停着）。
 *
 * 几条硬规矩：
 *   - 内置模型的 key 不出这台机器（所有者 2026-11-16 定）：传上去的包先查一遍，带着内置 key 的值或 dotenv / 私钥文件就不传；
 *     云端的设置是现写的一份，不拷本机的；云端用的模型只能挑主人自己配了 key 的。
 *   - 口令只在这台 Mac 上留明文（cloud-hosts.json，进了凭据拒读写名单），云端只有散列。
 *   - 建机器时不改 Host（见 remote-access.test.ts）：云端 App 的本机端口靠"Host 必须是本机"挡住公开地址。
 *
 * 现在只认开发形态（App 目录里有 package-lock.json，比如仓库里直接跑）；装好的 App 要等公开仓的 Release 里有 Linux 包
 * （所有者 2026-11-16 定的发法，还没做）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { app } from 'electron'
import { ALL_TRAFFIC, loadSdk, requireApiKey } from './cloud-computer-manager'
import { readCloudHosts, setTeamMoving, stopTeamCloudHost, updateCloudHost } from './cloud-hosts-store'
import { builtinProviderKeys, getCloudComputerConfig, getModelPresetFull, getModelProviderFull, isBuiltinModelCredential } from './config-manager'
import { ENV } from './env'
import { getLocaleState } from './locale-manager'
import { REMOTE_AUTH_HEADER, buildRemoteAccessFile, generatePasscode } from './remote-access'
import { tarGz } from './team-transfer'

/** 云端 App 的远程端口 */
export const CLOUD_HOST_PORT = 3032
const HOME = '/home/user'
/** 免费档单次最长连续跑 1 小时；到点休眠，有人访问公开地址再自动叫醒 */
const MAX_RUN_MS = 60 * 60_000
const INSTALL_TIMEOUT_MS = 15 * 60_000
const READY_TIMEOUT_MS = 3 * 60_000

export type CloudHostStep = 'pack' | 'machine' | 'upload' | 'install' | 'start' | 'ready'

/** 界面要的：地址和口令（口令只在团队设置里那一段要的时候给） */
export function getCloudHost(teamId: string): { url: string; passcode: string; machineId: string } | null {
  const record = readCloudHosts()[teamId]
  return record ? { url: `https://${record.host}`, passcode: record.passcode, machineId: record.machineId } : null
}

// ---- 要传上去的包 ----

const FORBIDDEN_NAME = /^\.env|\.pem$|\.p12$|\.key$|^id_rsa|^id_ed25519/i
/** 运行要的就这几样；out/ 里别的（tsc 的散件、构建配置）不带 */
const BUNDLE_PARTS = ['out/main', 'out/preload', 'out/renderer', 'resources', 'package.json', 'package-lock.json']

/** 这台机器上内置服务的 key（env.ts 里那几把 + 标了 builtin 的服务商）：一个字都不许跟着包出门 */
function builtinSecrets(): Buffer[] {
  const fromEnv = Object.keys(ENV).filter(name => name.endsWith('_KEY')).map(name => process.env[name] ?? '')
  return Array.from(new Set([...fromEnv, ...builtinProviderKeys()])).filter(value => value.length >= 8).map(value => Buffer.from(value))
}

/**
 * 把能在云端装起来的那几样打成一个包。出门前查：没有 dotenv / 私钥文件，文本里没有内置 key 的值。查到就不打包（抛错说明是哪个文件）。
 */
export async function packAppBundle(appPath: string = app.getAppPath()): Promise<Buffer> {
  if (!existsSync(join(appPath, 'package-lock.json')) || !existsSync(join(appPath, 'out', 'main', 'index.js'))) {
    throw new Error('这个 App 不是能搬上云端电脑的形态：要在仓库里先构建（out/ 和 package-lock.json 都在）。装好的 App 要等有了 Linux 版的包。')
  }
  const parts = BUNDLE_PARTS.filter(part => existsSync(join(appPath, part)))
  const files = parts.flatMap(part => {
    const full = join(appPath, part)
    if (!part.startsWith('out/') && part !== 'resources') return [full]
    return readdirSync(full, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  })
  const secrets = builtinSecrets()
  for (const file of files) {
    const rel = file.slice(appPath.length + 1)
    if (FORBIDDEN_NAME.test(basename(file))) throw new Error(`包里不能有 ${rel}（看着像凭据文件）`)
    const content = secrets.length ? readFileSync(file) : null
    if (content && secrets.some(secret => content.includes(secret))) throw new Error(`包里的 ${rel} 带着内置服务的 key，不能传上云端电脑`)
  }
  return tarGz(['-C', appPath, ...parts])
}

/** 云端的安装脚本：Node（从 npm 源取，nodejs.org 不在上网名单里）→ 解包 → 装依赖 → Electron 本体 */
export function installScript(electronVersion: string): string {
  return [
    'set -e',
    'export PATH="$HOME/bin:$PATH"',
    'mkdir -p ~/node ~/npm ~/bin ~/app',
    'if [ ! -x ~/bin/node ]; then',
    `  V=$(curl -fsS https://registry.npmjs.org/node-linux-x64 | python3 -c "import json,sys; d=json.load(sys.stdin); v=[k for k in d['versions'] if k.startswith('22.') and '-' not in k]; print(sorted(v, key=lambda s:[int(x) for x in s.split('.')])[-1])")`,
    '  curl -fsSL "https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-$V.tgz" | tar xz -C ~/node',
    `  T=$(curl -fsS https://registry.npmjs.org/npm/latest | python3 -c "import json,sys; print(json.load(sys.stdin)['dist']['tarball'])")`,
    '  curl -fsSL "$T" | tar xz -C ~/npm',
    '  ln -sf ~/node/package/bin/node ~/bin/node',
    `  printf '#!/bin/sh\\nexec "$HOME/bin/node" "$HOME/npm/package/bin/npm-cli.js" "$@"\\n' > ~/bin/npm`,
    '  chmod +x ~/bin/npm',
    'fi',
    'cd ~/app',
    'tar xzf ~/bundle.tgz 2>/dev/null',
    // 依赖的安装脚本一律不跑（根上的 postinstall 要 electron-builder，云端没有）；要用的两个下面手动跑
    'npm ci --omit=dev --legacy-peer-deps --ignore-scripts > ~/npm-ci.log 2>&1',
    `npm install --no-save --legacy-peer-deps --ignore-scripts electron@${electronVersion} > ~/npm-electron.log 2>&1`,
    '(cd node_modules/electron && node install.js)',
    '(cd node_modules/esbuild && node install.js)',
    '(cd node_modules/@vscode/ripgrep && node lib/postinstall.js > /dev/null 2>&1) || echo RIPGREP_SKIPPED',
    'test -x node_modules/electron/dist/electron',
    'echo INSTALL_OK'
  ].join('\n')
}

const START_SCRIPT = [
  'cd ~/app',
  'DISPLAY=:0 OPENPIPAL_DISABLE_APP_TRACKING=1 setsid -f ./node_modules/electron/dist/electron . > ~/app.log 2>&1 < /dev/null',
  'echo STARTED'
].join('\n')

function electronVersion(appPath: string): string {
  const pkg = JSON.parse(readFileSync(join(appPath, 'package.json'), 'utf8')) as { devDependencies?: Record<string, string>; dependencies?: Record<string, string> }
  const version = (pkg.devDependencies?.electron || pkg.dependencies?.electron || '').replace(/^[\^~]/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('package.json 里找不到 Electron 的版本')
  return version
}

/** SDK 的 files.write 收 ArrayBuffer：Buffer 可能只是一块大内存里的一段，切出自己那段 */
const bytesOf = (buffer: Buffer): ArrayBuffer => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer

async function waitReady(host: string): Promise<void> {
  const until = Date.now() + READY_TIMEOUT_MS
  let last = ''
  while (Date.now() < until) {
    try {
      const res = await fetch(`https://${host}/health`, { signal: AbortSignal.timeout(10_000) })
      const body = await res.json().catch(() => null) as { remote?: boolean } | null
      if (res.ok && body?.remote === true) return
      last = `HTTP ${res.status}`
    } catch (error) {
      last = (error as Error).message
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error(`云端电脑上的 App ${READY_TIMEOUT_MS / 60_000} 分钟没起来（最后一次：${last}）`)
}

/**
 * 开一台机器、装好 App、放进团队、起起来。返回公开地址和口令（口令同时记在本机 cloud-hosts.json）。
 * 中途失败机器照样记着（stopTeamCloudHost 能删掉），错误往上抛。
 */
async function hostTeam(teamId: string, teamBundle: Buffer, model: CloudModelSettings | undefined, onStep: (step: CloudHostStep) => void): Promise<{ url: string; passcode: string }> {
  const { apiKey } = requireApiKey()
  const appPath = app.getAppPath()
  onStep('pack')
  const bundle = await packAppBundle(appPath)
  const version = electronVersion(appPath)

  onStep('machine')
  const { Sandbox } = await loadSdk()
  const { network, allowedSites } = getCloudComputerConfig()
  const sandbox = await Sandbox.create({
    apiKey,
    timeoutMs: MAX_RUN_MS,
    lifecycle: { onTimeout: 'pause', autoResume: true },
    // 公开地址要从浏览器 / 手机直接进来（门是我们自己的口令）；出去的流量照设置里的上网名单，另放模型服务的域名
    network: { allowPublicTraffic: true, ...(network === 'open' ? {} : { allowOut: Array.from(new Set([...allowedSites, ...(model ? [model.site] : [])])), denyOut: [ALL_TRAFFIC] }) }
  })
  const host = sandbox.getHost(CLOUD_HOST_PORT)
  const passcode = generatePasscode()
  updateCloudHost(teamId, () => ({ machineId: sandbox.sandboxId, host, passcode, ready: false }))

  onStep('upload')
  await sandbox.files.write(`${HOME}/bundle.tgz`, bytesOf(bundle))

  onStep('install')
  const installed = await sandbox.commands.run(installScript(version), { timeoutMs: INSTALL_TIMEOUT_MS }).catch((error: { stderr?: string; message?: string }) => {
    throw new Error(`云端电脑上装 App 失败：${(error.stderr || error.message || '').slice(-600)}`)
  })
  if (!installed.stdout.includes('INSTALL_OK')) throw new Error(`云端电脑上装 App 没装完：${installed.stdout.slice(-400)}`)

  // 云端的设置是现写的一份：不拷本机的（本机的里有内置服务和别的 key）；模型是主人挑的那个（自己配的 key）
  const data = `${HOME}/.openpipal`
  await sandbox.files.write(`${data}/config.json`, JSON.stringify({
    configVersion: 2, onboardingCompleted: true, appFollowingEnabled: false, localePreference: getLocaleState().locale,
    ...(model?.settings ?? {})
  }, null, 2))
  await sandbox.files.write(`${data}/remote-access.json`, await buildRemoteAccessFile(passcode, CLOUD_HOST_PORT, host))
  await sandbox.files.write(`${HOME}/team.tgz`, bytesOf(teamBundle))
  await sandbox.commands.run(`tar xzf ${HOME}/team.tgz -C ${data} 2>/dev/null && rm -f ${HOME}/team.tgz && chmod 700 ${data} && chmod 600 ${data}/config.json ${data}/remote-access.json`)

  onStep('start')
  await sandbox.commands.run(START_SCRIPT)
  await waitReady(host)
  updateCloudHost(teamId, record => record && { ...record, ready: true })
  onStep('ready')
  return { url: `https://${host}`, passcode }
}

// ---- 云端用的模型：所有者 2026-11-16 定，内置模型的 key 不出这台电脑，只能带主人自己配了 key 的 ----

export interface CloudModelSettings {
  /** 写进云端设置的那几项 */
  settings: Record<string, unknown>
  /** 模型服务的域名：云端的上网名单要放它 */
  site: string
}

export function cloudModelSettings(presetId: string): CloudModelSettings {
  const preset = getModelPresetFull(presetId)
  if (!preset) throw new Error('找不到这个模型')
  if (preset.builtin || isBuiltinModelCredential(preset.config)) throw new Error('内置模型的 key 不出这台电脑：挑一个你自己配了 key 的模型')
  if (!preset.config.apiKey || !preset.config.baseUrl) throw new Error('这个模型没配全（缺地址或 key）')
  const provider = preset.providerId ? getModelProviderFull(preset.providerId) : null
  return {
    settings: {
      modelConfig: preset.config,
      modelProviders: provider ? [provider] : [],
      modelPresets: [{ id: preset.id, name: preset.name, ...(provider ? { providerId: provider.id } : {}), config: preset.rawConfig }],
      activePresetId: preset.id
    },
    site: new URL(preset.config.baseUrl).hostname
  }
}

// ---- 搬过去、搬回来 ----

async function remoteSession(url: string, passcode: string): Promise<Record<string, string>> {
  const res = await fetch(`${url}/remote/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode }), signal: AbortSignal.timeout(30_000)
  })
  const body = await res.json().catch(() => null) as { token?: string } | null
  if (!res.ok || !body?.token) throw new Error(`进不了云端电脑上的 App（HTTP ${res.status}）`)
  return { [REMOTE_AUTH_HEADER]: body.token }
}

/**
 * 团队搬到云端电脑：本机这份先停下（正在跑的全停；"正在搬"和之后"在云端电脑上"都让 teamHaltReason 拦住本机的一切入口）
 * → 打包 → 开机器、装 App、放进团队、起起来。任何一步失败：删掉机器，本机这份照常。
 * 搬过去以后以云端那份为准（所有者 2026-11-16 定）；本机这份停着，等搬回来。
 */
export async function moveTeamToCloud(teamId: string, options: { modelPresetId?: string; onStep?: (step: CloudHostStep) => void } = {}): Promise<{ url: string; passcode: string }> {
  if (readCloudHosts()[teamId]) throw new Error('这个项目已经在云端电脑上了')
  const { getTeamDetail, notifyTeamChanged, teamHaltReason } = await import('./team-store')
  if (teamHaltReason(teamId)) throw new Error('项目停着（暂停或归档）：先恢复再搬')
  // 改代码的项目：仓库和任务的副本都在这台电脑上（副本的对象借本机源仓库读，.git 里记着本机的绝对路径），搬过去用不了，搬回来时本机的副本还会被换下进废纸篓
  const detail = getTeamDetail(teamId)
  if (detail?.repo) throw new Error(`这个项目改的是这台电脑上的代码仓库（${detail.repo.dir}），搬不到云端电脑上：先在项目设置里把「代码仓库」改成不用`)
  const { listConversations } = await import('./conversation-service')
  const copies = (await listConversations()).filter(c => c.teamId === teamId && c.config?.teamThread?.repo && existsSync(c.config.teamThread.repo.dir))
  if (copies.length) throw new Error(`这个项目里有 ${copies.length} 条改代码的任务，各有一份在这台电脑上的仓库副本，搬不到云端电脑上：先合并或删掉这些任务`)
  const model = options.modelPresetId ? cloudModelSettings(options.modelPresetId) : undefined
  const { stopTeamWork } = await import('./team-threads')
  setTeamMoving(teamId, true)
  stopTeamWork(teamId)
  notifyTeamChanged(teamId)
  try {
    const { exportTeamBundle } = await import('./team-transfer')
    return await hostTeam(teamId, await exportTeamBundle(teamId), model, options.onStep ?? (() => undefined))
  } catch (error) {
    await stopTeamCloudHost(teamId).catch(() => undefined)
    throw error
  } finally {
    setTeamMoving(teamId, false)
    notifyTeamChanged(teamId)
  }
}

/**
 * 团队搬回本机：云端的先暂停（正在跑的全停）→ 从云端的 App 取整个团队的包 → 放回本机（换下来的旧东西进废纸篓）→ 删机器 → 本机恢复。
 * 取包或放回失败就停在原处：云端的机器和数据都还在，本机那份没动，可以再试。
 */
export async function moveTeamBack(teamId: string, trash: (path: string) => Promise<void>): Promise<{ conversations: number; tasks: number; addedAgents: string[] }> {
  const record = readCloudHosts()[teamId]
  if (!record) throw new Error('这个项目不在云端电脑上')
  const url = `https://${record.host}`
  const auth = await remoteSession(url, record.passcode)
  const paused = await fetch(`${url}/api/teams/${encodeURIComponent(teamId)}/status`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }), signal: AbortSignal.timeout(30_000)
  })
  if (!paused.ok) throw new Error(`云端电脑上的项目停不下来（HTTP ${paused.status}）`)
  const res = await fetch(`${url}/api/teams/${encodeURIComponent(teamId)}/export`, { headers: auth, signal: AbortSignal.timeout(10 * 60_000) })
  if (!res.ok) throw new Error(`从云端电脑取项目失败（HTTP ${res.status}）`)
  const { importTeamBundle } = await import('./team-transfer')
  const result = await importTeamBundle(teamId, Buffer.from(await res.arrayBuffer()), trash)
  await stopTeamCloudHost(teamId)
  // 包里的 team.md 是云端刚停下时的"暂停"：本机恢复（记录已删，不再算在云端电脑上）
  const { setTeamStatus } = await import('./team-store')
  setTeamStatus(teamId, null)
  return result
}
