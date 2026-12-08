/**
 * Sandbox Manager — OS 级沙箱隔离
 *
 * 使用 @anthropic-ai/sandbox-runtime (SRT，Anthropic 的开源库，不是 Pi 的) 在 macOS 上通过 Seatbelt (sandbox-exec)、
 * 在 Linux 上通过 bubblewrap 实现进程级别的文件系统和网络隔离。Windows 上不启用（见 initSandbox）。
 *
 * 升级这个库之前先读 docs/claude/known-limitations.md「沙箱库」一节：它的规则语义变过（0.0.83 起带通配的拒绝
 * 连匹配项下面整棵都盖住），我们有几处写法是照着它的语义调的；tests/unit/sandbox-behavior-contract.test.ts 是真沙箱里的行为对照表。
 *
 * 设计原则：
 * - 初始化失败时 graceful fallback 到现有三层安全模型
 * - 不阻塞应用启动
 * - 配置可通过环境变量覆盖
 */

import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import {
  SENSITIVE_DIRS,
  ALLOWED_DIRS,
  canonicalizeSecurityPath,
  listWorkspaceRoots,
  pathWithin,
  registerWorkspaceRoot,
  tenantAllowWrite,
  tenantSandboxFilesystem,
  type SandboxTenant
} from './pi-security'
import { getWorkingDir } from './config-manager'
import {
  buildEnvTemplateReadAllowGlobs,
  buildGitDotenvExcludeBody,
  getCredentialReadDenyPaths,
  listPluginBackendDirs,
  SENSITIVE_READ_GLOBS
} from './credential-paths'
import { dataPath, getDataRoot } from './data-root'
import { osSandboxAvailableOnPlatform } from './security-paths'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'

/**
 * 工具链缓存目录——不是"工作范围"，但不给写 `npm install` / `pip install` / `cargo build`
 * 全都 EPERM 失败。以前是靠 allowWrite 里那个 '.' 在装机版展开成整盘可写才碰巧能跑；
 * 去掉 '.' 之后必须显式列出来，否则收紧的代价直接落在最常用的那条命令上。
 * 注意 bash 在沙箱下判 safe 且不做路径检查，OS 拒绝只会回一句裸 EPERM，模型看不懂也纠不了偏。
 */
const TOOLCHAIN_CACHE_DIRS = [
  '.npm', '.cache', '.cargo', '.rustup', '.pnpm-store', '.bun', '.yarn', '.gradle', '.m2',
  path.join('Library', 'Caches'),
].map(d => path.join(os.homedir(), d))

// 延迟加载 ESM-only 模块，避免 Electron CJS 主进程的 require() 报错
let _SRT: any = null
async function getSRT() {
  if (!_SRT) {
    const mod = await import('@anthropic-ai/sandbox-runtime')
    _SRT = mod.SandboxManager
  }
  return _SRT
}

// =====================================================================
// 状态
// =====================================================================

let _initialized = false
let _enabled = false

// =====================================================================
// 配置
// =====================================================================

/** 模型服务：不通这些就没法对话 */
const AI_API_DOMAINS = [
  'api.anthropic.com',
  'api.openai.com',
  'api.deepseek.com',
  'generativelanguage.googleapis.com',
  'api.tavily.com',
]

/**
 * 取包与取代码：编码场景的最低要求。
 *
 * 实测（cwd=/ 真沙箱）：只放 registry.npmjs.org 时，`curl https://github.com` 与
 * `git ls-remote https://github.com/...` 都被代理挡成 `CONNECT tunnel failed, response 403`——
 * 装个 git 依赖、看眼上游代码全做不了。补齐后同样的命令回 200 / 拿到真实 commit sha，
 * 而未授权域（example.com）仍然 403，白名单该拦的照拦。
 *
 * 注意 SSH 走不通且补不了：SRT 只代理 HTTP/HTTPS，沙箱里 DNS 也不放行，
 * `ssh git@github.com` 直接卡在 "Could not resolve hostname"。git 只能走 HTTPS。
 */
const PACKAGE_AND_SOURCE_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'github.com',
  'codeload.github.com',           // npm/pip 装 git 依赖时下载 tarball 的实际主机
  'objects.githubusercontent.com', // release 附件与 LFS
  'raw.githubusercontent.com',
  'pypi.org',
  'files.pythonhosted.org',
]

function splitDomainList(value: string | undefined): string[] {
  return (value || '').split(',').map(d => d.trim()).filter(Boolean)
}

/**
 * 允许出站的域名。
 *
 * 两个环境变量语义不同，别混：
 * - `OPENPIPAL_ALLOWED_DOMAINS` **整表替换**（历史行为，用来收窄——想只放行两个域就设它）
 * - `OPENPIPAL_EXTRA_ALLOWED_DOMAINS` **在默认表上追加**（想加一个公司私有 registry 用它）
 *
 * 分成两个而不是把前者改成追加：改语义会让"用它收窄"的人静默失去收窄效果，
 * 那是安全方向的回归；而只有前者时，想加一个域就得把整张默认表重抄一遍，抄漏一个
 * AI API 域就是整个应用连不上模型。
 */
function getAllowedDomains(): string[] {
  const replaced = splitDomainList(process.env.OPENPIPAL_ALLOWED_DOMAINS)
  const base = replaced.length > 0 ? replaced : [...AI_API_DOMAINS, ...PACKAGE_AND_SOURCE_DOMAINS]
  return Array.from(new Set([...base, ...splitDomainList(process.env.OPENPIPAL_EXTRA_ALLOWED_DOMAINS)]))
}

/**
 * 说给 AI 听的那份名单：沙箱里的命令默认连得上哪些网站。模型服务那几个域不列——
 * 那是 App 自己连模型用的，AI 的命令用不着，列出来只会让它以为能拿来干别的。
 */
export function listSandboxSites(): string[] {
  return getAllowedDomains().filter(domain => !AI_API_DOMAINS.includes(domain))
}

/**
 * 随包自带的 ripgrep 路径；没有随包那份时返回 null。
 *
 * SRT 初始化时硬性检查 `rg` 存不存在，找不到就抛错、整段 OS 沙箱降级成应用层安全模型，
 * 用户看到的就是"系统沙箱未启用，已安全禁用 Shell 执行"。2026-09-05 实撞：所有者机器上
 * Homebrew 的 ripgrep 被卸掉，同一个装机包前一天还是"沙箱已启用"；新装的机器上默认根本没有 rg。
 * macOS 分支其实从不调用 rg（只有 Linux 用它扫危险文件），但检查是硬的，所以随包带一份
 * （@vscode/ripgrep 按平台拆成可选依赖，MIT），沙箱不再看用户机器装了什么。
 *
 * 装机版里这个包在 app.asar 内，二进制执行不了；electron-builder.yml 的 asarUnpack 把它落成
 * app.asar.unpacked 下的真实文件，这里直接指向那份真实文件，不靠 Electron 的 asar 补丁。
 * 从 __dirname 往上找 node_modules：装机版是 app.asar/out/main，dev 是 out/main，单测是 src/main。
 */
export function resolveBundledRipgrep(): string | null {
  const binary = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const rel = path.join('node_modules', '@vscode', `ripgrep-${process.platform}-${process.arch}`, 'bin', binary)
  let dir = __dirname
  for (let i = 0; i < 6; i++) {
    const candidate = path
      .join(dir, rel)
      .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Linux 上的一处挂载顺序问题（在 SRT 0.0.44 上实测到的，linux-sandbox-utils.js 的 generateFilesystemArgs）：
 * 拒读是把 /dev/null（文件）或 tmpfs（目录）挂到那条路径上；拒写是把**真的那份**只读挂回同一条路径，而且排在拒读之后。
 * bwrap 里后挂的盖住先挂的——一条路径同时在拒读和拒写里时，真文件又露了出来（只读，但读得到）。
 * 数据目录在可写名单里，凭据文件两张表都在，正好踩中：2026-11-16 在 E2B 的 Ubuntu 上实测，沙箱里的命令读到了
 * 配置文件和本机令牌，而只在拒读里的 ~/.ssh 是空的。macOS 不受影响（Seatbelt 是规则不是挂载，两条都生效）。
 *
 * 所以只在 Linux 上处理：已经存在、又在拒读里的路径不再放进拒写——挂上去的 /dev/null、tmpfs 本来就写不到真文件；
 * 还不存在的照留（拒读对不存在的路径不起作用，要靠拒写拦"先建一个出来"）。带通配的条目不动（库在 Linux 上对拒写的通配本来就跳过）。
 * "在不在"每条命令现看（wrapCommandStrict 在 Linux 上每条都现拼一份）：凭据文件可能在沙箱初始化之后才生出来（本机令牌、远程口令）。
 * 日落：沙箱库把拒写的只读挂载排到拒读前面（或改成不互相覆盖）时删掉，登记在 mechanism-registry.md。
 * 0.0.83 已经修了：2026-11-26 在本机 Linux 容器里不去重直接跑，凭据文件和凭据目录都读不到（同一个容器里 0.0.44 读得到）。
 * 还没在真的云端电脑上验过，这层先留着（留着无害）；验过就连同 wrapCommandStrict 里 Linux 每条现拼的那个分支一起删。
 */
export function denyWriteForPlatform(
  denyWrite: string[],
  denyRead: string[],
  platform: NodeJS.Platform = process.platform,
  exists: (target: string) => boolean = fs.existsSync
): string[] {
  if (platform !== 'linux') return denyWrite
  const readDenied = new Set(denyRead)
  return denyWrite.filter(target => !(readDenied.has(target) && !/[*?[]/.test(target) && exists(target)))
}

/**
 * 构建沙箱运行时配置。
 *
 * 传了有身份的 tenant（Pal / 团队）就加租户墙（pi-security.ts tenantSandboxFilesystem）：
 * denyRead / denyWrite 末尾追加别人的目录；放行写的表里把 agents/、teams/ 两棵树拿掉、只放回自己的那几块（tenantAllowWrite）。
 * 不传或两样都空 = 与以前一字不差。凭据拒读拒写、网络都原样。
 */
export function buildSandboxConfig(tenant?: SandboxTenant): SandboxRuntimeConfig {
  const bundledRipgrep = resolveBundledRipgrep()
  const walls = tenant ? tenantSandboxFilesystem(tenant) : null
  const workspaceRoots = listWorkspaceRoots()
  // 工作根是全进程共用的一张表，别的团队话题登记过的 shared/ 也在里面；allowRead 压过 denyRead，
  // 不去掉的话那些目录里的 .env.example 会从租户墙上漏出来
  // （墙上的条目要么是目录、要么是 `前缀**` 通配，按 SRT 同一种语义比）
  const readableRoots = walls
    ? workspaceRoots.filter(r => !walls.denyRead.some(d => d.endsWith('**')
      ? r.startsWith(d.slice(0, -2))
      : r === d || r.startsWith(d + path.sep)))
    : workspaceRoots
  const denyRead = [...SENSITIVE_DIRS, ...SENSITIVE_READ_GLOBS, ...(walls?.denyRead ?? [])]
  // 项目任务在仓库副本里干活（keepOut = 主人仓库的根）：表里登记在主人仓库里面的根全拿掉——以前只拿掉和它一模一样的那条，
  // App 后台 git 登记的 <仓库>/.git 就漏给了任务（2026-12-05 任务用 update-ref 挪了主人的 main，设计稿 §14）。.git 再在下面明着拒写
  const keepOut = tenant?.keepOut ? canonicalizeSecurityPath(tenant.keepOut) : undefined
  const ownerGit = keepOut ? path.join(keepOut, '.git') : undefined
  const writableRoots = keepOut ? workspaceRoots.filter(root => !pathWithin(root, keepOut)) : workspaceRoots
  const allowWrite = [...ALLOWED_DIRS, ...TOOLCHAIN_CACHE_DIRS, ...writableRoots, ...(ownerGit && tenant?.ownerGit ? [ownerGit] : [])]
  return {
    ...(bundledRipgrep ? { ripgrep: { command: bundledRipgrep } } : {}),
    filesystem: {
      denyRead,
      // 把 `.env.example` 这类模板从上面那条宽 `.env*` 拒读里放回来，**只在已登记的
      // 工作目录内**。allowRead 压过 denyRead，不限范围就会连 `~/.ssh` / `~/.aws` /
      // `~/.openpipal` 的拒读一起打穿（理由与实案见 credential-paths.ts 那两个函数）。
      // **只放读不放写**：下面 denyWrite 里的 `.env*` 原样保留，而 denyWrite 压过
      // allowWrite，所以写这一半没有被这条削弱。
      allowRead: buildEnvTemplateReadAllowGlobs(readableRoots),
      // 不要写 '.'：SRT 的 normalizePathForSandbox 用 process.cwd() 解析它
      // （sandbox-utils.js:170,181），而装机版从 Finder 启动时 cwd 是 '/' ——
      // 那会展开成 (allow file-write* (subpath "/")) 整盘可写，等于沙箱白装。
      // 工作目录要放行就显式登记（registerWorkspaceRoot），拿到的是已解析的绝对路径。
      // 有身份的调用方：数据目录换成了它的各个子项（tenantAllowWrite），其中拒读的那几项（凭据文件、凭据目录）不能跟着列进放行——
      // macOS 上拒绝压过放行、列不列一样；Linux 上库会把「放行写的路径」重新挂回去，盖掉拒读挂上去的空目录，凭据就露出来了
      // （2026-11-26 Linux 容器里实测：列进去时读得到凭据目录里的令牌，去掉后读不到）
      allowWrite: walls ? tenantAllowWrite(allowWrite, walls).filter(root => !denyRead.includes(root)) : allowWrite,
      // 放开 .git/config（所有者 2026-11-26 知情后定的）。沙箱库有一批固定的拒写按主进程的启动目录锚定：开发时启动目录是仓库，
      // 这批只管仓库里；装机版从访达启动，启动目录是 /，这批管到整台机器——于是装机版里 git init / clone / remote add / config
      // 全卡在写 .git/config 上（打好的 App 里实测），开发模式和所有验收却一直是通的。不放开，装机版的 Pal 建不了仓库。
      // 代价：.git/config 里能配 core.hooksPath / core.fsmonitor 这类「跑 git 时顺带执行」的东西，用户之后自己在终端对这个仓库
      // 跑 git 时会在沙箱外执行；下面拒写 .git/hooks 那条因此能被改指钩子目录绕开。write / edit 工具写 .git/ 内部仍然每次都问。
      allowGitConfig: true,
      denyWrite: denyWriteForPlatform([
        // 同样不能用相对写法：'.env' / '.git/hooks' 会按 process.cwd() 解析，装机版
        // 打成 '/.env'、'/.git/hooks'，等于这两条从来没生效过。改成绝对 glob，与
        // SENSITIVE_READ_GLOBS 里 '/**/.[eE][nN][vV]*' 同一套写法。
        // （.env 已被 SENSITIVE_READ_GLOBS 覆盖，这里只补 git hooks——它是"改一个文件
        //   就能在下次 commit 时执行任意代码"的逃逸面。）
        // 写成 '/*' 是 0.0.44 时定的：那时带通配的拒绝只按整串比，'/**/.git/hooks/**' 会被剥掉尾部 '/**'、
        // 只拒到 hooks 目录这个 inode，里面的钩子文件照样能写。0.0.83 起带通配的拒绝连匹配项下面整棵都盖住，
        // 两种写法都拦得住；留着 '/*'，真沙箱里验的也是这一条（sandbox-behavior-contract.test.ts）。
        '/**/.git/hooks/*',
        ...getCredentialReadDenyPaths(),
        ...SENSITIVE_READ_GLOBS,
        // 带后端的已装插件整个只读：那里的代码在沙箱之外被执行（理由与探针见 credential-paths.ts listPluginBackendDirs）。
        // 是拼配置这一刻列出来的——装 / 卸插件之后要重拼一次（plugin-import.ts 里调 syncSandboxWorkspaceRoots）
        ...listPluginBackendDirs(),
        // 租户墙：别人的目录在拒写里再列一遍（放行里本来就没有它们，见 pi-security.ts tenantAllowWrite）
        ...(walls?.denyWrite ?? []),
        // 任务写不到主人仓库的 .git：拒写压过放行，所以装着这个仓库的更大的工作根、项目共享文件夹（仓库就在里面时）都盖不过去
        ...(ownerGit && !tenant?.ownerGit ? [ownerGit] : []),
      ], denyRead),
    },
    network: {
      allowedDomains: getAllowedDomains(),
      deniedDomains: [],
      allowLocalBinding: true, // 允许绑定本地端口（dev server 等）
    },
  }
}

/**
 * 沙箱下给 git 用的空模板目录。
 *
 * 上面 denyWrite 里那条 hooks 拒写 glob 是防"写个钩子，下次 commit 就执行任意代码"，
 * 必须留着。但 `git init` 和 `git clone` 每次都会把默认模板里的 `hooks/*.sample`
 * 拷进新仓库，于是这两条命令在沙箱里 **100% 失败**（2026-08-23 实测）：
 *
 *     fatal: cannot copy '.../git-core/templates/hooks/commit-msg.sample'
 *            to '.../.git/hooks/commit-msg.sample': Operation not permitted
 *
 * 那些 `.sample` 文件是给人看的示例，git 永远不会执行它们，少了没有任何功能损失。
 * 指一个空目录，git 就什么都不拷 —— 拒写规则一个字都不用松。
 */
export function getGitTemplateDir(): string {
  const dir = dataPath('git-empty-template')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    // 建不出来就算了：大不了回到"沙箱里 clone 不了"的老样子，不该因此让整条命令起不来
  }
  return dir
}

/**
 * 沙箱下发给 git 的排除清单文件（内容与理由见 credential-paths.ts 的
 * `buildGitDotenvExcludeBody`）。和上面的空模板目录是同一类东西：拒读/拒写规则一个字不松，
 * 只是别让 git 一头撞上去。
 *
 * **用户自己的全局 ignore 一并带上**。`core.excludesFile` 是整体替换，不叠加；
 * 直接换掉会把用户 `~/.config/git/ignore` 里的 `.DS_Store` 之类全丢了，
 * `git status` 突然多出一堆噪音。这里读默认位置拼在前面，用户的规则仍然生效。
 * （用户若在 gitconfig 里把 `core.excludesFile` 指到了别处，沙箱期间会被我们这份顶掉——
 * 代价是那份自定义清单暂时失效，换的是 git 能跑起来。已在机制台账里记这一笔。）
 *
 * 每次调用都比对内容再决定写不写：用户改了自己的 ignore，下一条命令就能跟上，
 * 而没改时不会平白多一次磁盘写。
 */
export function getGitDotenvExcludesFile(): string {
  const target = dataPath('git-dotenv-exclude')
  const userGlobal = path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'git', 'ignore'
  )
  let inherited = ''
  try {
    inherited = fs.readFileSync(userGlobal, 'utf8')
    if (inherited && !inherited.endsWith('\n')) inherited += '\n'
  } catch {
    // 没有全局 ignore 是常态，不是错误
  }
  const desired = inherited + buildGitDotenvExcludeBody()
  let current = ''
  try {
    current = fs.readFileSync(target, 'utf8')
  } catch {
    // 首次运行还没有这个文件——和「内容需要更新」走同一条写入路径，不必分开处理
  }
  if (current !== desired) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, desired)
    } catch {
      // 写不出来就退回今天的样子：git 在「.env 未被忽略」的仓库里仍会撞墙，
      // 但不该因为一个辅助文件写失败就让整条命令起不来
    }
  }
  return target
}

// =====================================================================
// 敏感环境变量过滤
// =====================================================================

/** 需要从沙箱环境中移除的敏感环境变量 */
const SENSITIVE_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'GOOGLE_API_KEY',
  'TAVILY_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'CLASSIN_SID',
]

/**
 * CLI 工具认的 git token 变量。用户已有什么就用什么 —— 不新造
 * OPENPIPAL_GIT_TOKEN 之类的自有概念，那要配、要存、要在设置页露脸，
 * 而它解决的问题这几个现成变量已经解决了。
 *
 * **`git` 自己不读这些变量**（2026-08-23 实测：Xcode 的 git 二进制里
 * `GIT_TERMINAL_PROMPT` 命中 2 次、`GITHUB_TOKEN`/`GH_TOKEN` 命中 0 次）。
 * 受益的是 `gh` / `glab` / `hub` —— 它们此前被无条件抹 token，等于完全不可用。
 * 裸 `git push` 走的是凭据 helper（macOS 上是钥匙串），那条通道本来就通，
 * 这个 Phase 给它加的是授权门，不是通道。
 */
const GIT_CREDENTIAL_ENV_KEYS = [
  'GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN', 'GIT_TOKEN',
  // 主进程注入的那份（git-credential-bridge）。它结尾也是 `_TOKEN`，
  // 不登记在这儿就会被下面的宽泛正则删掉，整套凭据桥就是死的。
  'OPENPIPAL_GIT_TOKEN',
] as const

/** 从一份环境里挑出 git token 变量（只挑真的是字符串的）。 */
export function pickGitCredentialEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {}
  for (const key of GIT_CREDENTIAL_ENV_KEYS) {
    if (typeof source[key] === 'string') picked[key] = source[key]
  }
  return picked
}

export interface SanitizeEnvironmentOptions {
  /**
   * 放行 git token 变量。只有"用户已授权这个项目 + 这条命令真的要连远端"
   * 两条同时成立时才传 true（判定在 git-policy / git-policy-store）。
   */
  allowGitCredentials?: boolean
}

/** Filter sensitive credentials from an arbitrary environment patch. */
export function sanitizeEnvironment(
  source: NodeJS.ProcessEnv,
  options: SanitizeEnvironmentOptions = {}
): NodeJS.ProcessEnv {
  const env = { ...source }
  // 先留底再删：GITHUB_TOKEN 既在 SENSITIVE_ENV_KEYS 里、又匹配下面的 _TOKEN$，
  // 想"放行时跳过删除"就得在两处各开一个口子，漏一处这个开关就是死的。
  // 删干净再把留底盖回去，只有一个地方决定放不放行。
  const restore = options.allowGitCredentials ? pickGitCredentialEnv(source) : {}
  for (const key of SENSITIVE_ENV_KEYS) {
    delete env[key]
  }
  // 也移除所有包含 _KEY、_SECRET、_TOKEN 的变量（宽泛匹配）
  for (const key of Object.keys(env)) {
    if (/_(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)$/i.test(key)) {
      delete env[key]
    }
  }
  return { ...env, ...restore }
}

/** 返回过滤后的进程环境变量（移除敏感 key） */
export function getSanitizedEnv(): NodeJS.ProcessEnv {
  return sanitizeEnvironment(process.env)
}

// =====================================================================
// 初始化
// =====================================================================

/**
 * 初始化沙箱。应在应用启动时调用一次。
 * 如果平台不支持或初始化失败，会 graceful fallback。
 */
export async function initSandbox(): Promise<boolean> {
  if (_initialized) return _enabled

  try {
    // Windows：沙箱库 0.0.83 起认这个平台了（要管理员权限装一个专用系统账号和防火墙规则，它自己标的是 alpha），我们还没接。
    // 不在这里挡住，下面就会拿一套 POSIX 写法的规则去初始化它。Windows 照旧走「逐条确认」那套应用层策略（security-paths.ts）。
    const SRT = osSandboxAvailableOnPlatform() ? await getSRT() : null
    if (!SRT?.isSupportedPlatform()) {
      console.log('[Sandbox] 当前平台不支持沙箱，降级到应用层安全模型')
      _initialized = true
      _enabled = false
      return false
    }

    // 上次用的工作目录先登记进来，否则首屏那个会话的仓库（若在 ALLOWED_DIRS 之外）
    // 要等到第一次切目录才被沙箱放行。
    registerWorkspaceRoot(getWorkingDir())

    const config = buildSandboxConfig()
    await SRT.initialize(config)
    _initialized = true
    _enabled = SRT.isSandboxingEnabled()

    if (_enabled) {
      console.log('[Sandbox] 沙箱已启用（macOS Seatbelt）')
      console.log(`[Sandbox] ripgrep 来源：${config.ripgrep ? `随包 ${config.ripgrep.command}` : 'PATH（随包那份缺失）'}`)
    } else {
      console.warn('[Sandbox] 沙箱初始化完成但未启用，降级到应用层安全模型')
    }

    return _enabled
  } catch (err: any) {
    console.error('[Sandbox] 初始化失败，降级到应用层安全模型:', err.message)
    _initialized = true
    _enabled = false
    return false
  }
}

/**
 * 工作目录变了之后把新的工作根同步进沙箱的 allowWrite。
 *
 * 沙箱是进程级的、启动时配一次，而工作目录是会话级的、随时能换。SRT 提供
 * updateConfig（见 sandbox-manager.d.ts ISandboxManager），下一条 wrapWithSandbox
 * 就会用新配置，已经在跑的命令不受影响——这正是我们要的语义：不打断当前这条，
 * 下一条开始放行新目录。
 *
 * 沙箱没起来时是 no-op：那种情况下 bash/execute_code 本来就被分类器整条禁掉。
 */
export async function syncSandboxWorkspaceRoots(): Promise<boolean> {
  if (!_enabled) return false
  try {
    const SRT = await getSRT()
    SRT.updateConfig(buildSandboxConfig())
    return true
  } catch (err: any) {
    // 同步失败只意味着新目录少了 OS 那层放行，分类器与既有配置都还在，不该炸掉调用方。
    console.warn('[Sandbox] 工作目录同步失败，沿用既有沙箱配置:', err.message)
    return false
  }
}

// =====================================================================
// 命令包装
// =====================================================================

/**
 * Wrap a command for a security boundary that has already auto-approved the
 * operation because sandboxing is active. A wrapper failure must reject
 * instead of silently executing the raw command.
 */
export async function wrapCommandStrict(command: string, tenant?: SandboxTenant): Promise<string> {
  if (!_enabled) return command
  const SRT = await getSRT()
  // 有身份的调用方：这条命令单独拼一份 filesystem（多了租户墙，别人的目录此刻现列），
  // 网络等其余配置照旧用进程级那份。Linux 上每条都现拼：拒读拒写去重看的是此刻文件在不在（denyWriteForPlatform）。
  // 别的情况走原路，一个字节都不变。
  if (tenant?.workspaceId || tenant?.teamId || process.platform === 'linux') {
    return SRT.wrapWithSandbox(command, undefined, { filesystem: buildSandboxConfig(tenant).filesystem })
  }
  return SRT.wrapWithSandbox(command)
}

/**
 * 同 wrapCommandStrict，另外让**这一条命令**多连得上 sites 里的网站（这条对话里用户批过的，见 local-site-access）。
 *
 * 沙箱的上网名单是进程级的一份，而批准是对话级的：不能把批过的网站并进那一份，否则别的对话也连得上。
 * 沙箱库按「编号」认命令——编号经代理的用户名带过去，是把一次连接和这份名单绑在一起的唯一东西，
 * 所以必须猜不到（16 字节随机数，库的硬要求），而且命令一结束就要 release()：留着不注销，
 * 那个编号就一直值得别的命令去冒用。
 * 2026-11-27 真沙箱实测（example.com）：不带编号 403；带登记过的编号 200；没登记的网站带着编号也 403；注销后同一编号 403。
 */
export async function wrapCommandWithSites(
  command: string,
  tenant: SandboxTenant | undefined,
  sites: string[]
): Promise<{ command: string; release(): void }> {
  if (!_enabled || sites.length === 0) return { command: await wrapCommandStrict(command, tenant), release() {} }
  const SRT = await getSRT()
  const commandId = randomBytes(16).toString('base64url')
  const release = (): void => SRT.unregisterCommandNetworkLists(commandId)
  SRT.registerCommandNetworkLists(commandId, { allowedDomains: sites })
  try {
    const scoped = tenant?.workspaceId || tenant?.teamId || process.platform === 'linux'
    const wrapped = await SRT.wrapWithSandbox(
      command,
      undefined,
      scoped ? { filesystem: buildSandboxConfig(tenant).filesystem } : undefined,
      undefined,
      { commandId }
    )
    return { command: wrapped, release }
  } catch (error) {
    release()
    throw error
  }
}

/**
 * Pal 做的应用，它的后端在沙箱里能碰哪些文件（上网沿用进程级那份名单）：
 * - 读：整个数据目录不给读（对话、记忆、别的应用的数据都在里面），只放回它自己的两处——代码目录和数据目录；
 *   数据目录之外照默认（凭据目录照拒）。
 * - 写：只有它自己的数据目录（建、改、改名、删都行）。代码目录不可写：装进来的那一份只有安装能换。
 *   （沙箱库 0.0.44 时数据目录里删不了、改不了名：整个数据目录拒读带出来的「防挪走」压过了可写；0.0.83 起库给可写目录补了放行。）
 * - 带通配的拒读（`.env*`、各插件的 mcp.json）压过这里的放读：它读不到自己那份 mcp.json、自己数据目录里 `.env` 开头的文件。
 * 比 Pal 自己跑命令时那份（buildSandboxConfig）更窄：应用的后端跑的时候没人盯着，按它要用的最小范围给。
 */
export function appServerFilesystem(pluginRoot: string, pluginData: string): SandboxRuntimeConfig['filesystem'] {
  const base = buildSandboxConfig().filesystem
  return {
    ...base,
    denyRead: [...base.denyRead, getDataRoot()],
    allowRead: [...(base.allowRead ?? []), pluginRoot, pluginData],
    allowWrite: [pluginData]
  }
}

/** 把应用后端的启动命令包进沙箱。沙箱没起来就抛错——宁可这个应用开不了，也不让 Pal 写的代码裸跑 */
export async function wrapAppServerCommand(command: string, pluginRoot: string, pluginData: string): Promise<string> {
  if (!_enabled) throw new Error('系统沙箱没有启用')
  const SRT = await getSRT()
  return SRT.wrapWithSandbox(command, undefined, { filesystem: appServerFilesystem(pluginRoot, pluginData) })
}

// =====================================================================
// 查询接口
// =====================================================================

/** 沙箱是否已启用 */
export function isSandboxed(): boolean {
  return _enabled
}

/** 清理沙箱资源 */
export async function resetSandbox(): Promise<void> {
  if (_enabled) {
    const SRT = await getSRT()
    await SRT.reset()
    _enabled = false
    _initialized = false
  }
}
