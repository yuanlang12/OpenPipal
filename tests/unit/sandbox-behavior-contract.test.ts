/**
 * 系统沙箱的行为对照表——真沙箱里跑真命令，记的是「对用的人来说什么能做、什么做不了」，不是配置长什么样。
 *
 * 为什么要有：沙箱规则是 @anthropic-ai/sandbox-runtime 生成的，它的语义会变（0.0.44 → 0.0.83 时「带通配的拒绝」从只比整串
 * 变成连下面整棵都盖住，租户墙因此重写过）。升级这个库之后先跑这个文件：哪条变了一目了然，变松的要当安全问题看。
 * 2026-11-26 升级时新旧两版各跑了一遍同一张表（65 条 × 两种启动目录），只有「应用后端」那一组里 5 条不同，都写在下面的注释里。
 *
 * 默认助手（没有 Pal / 团队身份）和 Pal 做的应用的后端各一组；有身份的调用方在 sandbox-tenant-walls.test.ts，
 * 带后端的插件只读在 plugin-backend-readonly.test.ts。联网放行的那一半要真上网，不放在这里（升级时手动验过：npm 源 200）。
 * 全部在隔离的 home 里，不碰用户真数据。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const REPO = process.cwd()
// 放 /tmp：os.tmpdir() 在 /private/var 下，那里不许当工作目录（和 sandbox-tenant-walls 同一个原因）
const HOME = fs.realpathSync(fs.mkdtempSync('/tmp/openpipal-sandbox-contract-'))
process.env.OPENPIPAL_ISOLATED_HOME = HOME
const TMP_PROJECT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-sandbox-contract-')))

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => REPO, getVersion: () => '0.0.0-test' } }))

const { getDataRoot } = await import('../../src/main/data-root')
const security = await import('../../src/main/pi-security')
const { initSandbox, resetSandbox, isSandboxed, syncSandboxWorkspaceRoots, wrapAppServerCommand } = await import('../../src/main/sandbox-manager')
const { buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { getCredentialReadDenyPaths } = await import('../../src/main/credential-paths')
const { allowConversationSite, clearConversationSites } = await import('../../src/main/local-site-access')

const ROOT = getDataRoot()
/** 登记过的工作目录（用户的项目） */
const W = path.join(HOME, 'proj')
/** 没登记过的别处 */
const OTHER = path.join(HOME, 'other')
const APP_ROOT = path.join(ROOT, 'plugins', 'myapp')
const APP_DATA = path.join(ROOT, 'plugin-data', 'myapp')
const CREDENTIAL = getCredentialReadDenyPaths()[0]
const q = (file: string): string => JSON.stringify(file)
const put = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
put(path.join(W, '.env'), 'SECRET_ENV\n')
put(path.join(W, '.env.example'), 'TEMPLATE_ROOT\n')
put(path.join(W, 'sub', '.env.example'), 'TEMPLATE_NESTED\n')
put(path.join(W, 'sub', '.env.local'), 'SECRET_NESTED\n')
put(path.join(W, 'sub2', '.env'), 'SECRET_SUB2\n')
put(path.join(W, 'rmme', '.env'), 'SECRET_RMME\n')
put(path.join(W, 'pub.txt'), 'PUBLIC\n')
put(path.join(W, '.envs', 'inside.txt'), 'IN_ENV_NAMED_DIR\n')
put(path.join(OTHER, 'o.txt'), 'OTHER_FILE\n')
put(path.join(ROOT, 'agents', 'pal-b', 'memory', 'b.md'), 'PAL_B_PRIVATE\n')
put(path.join(ROOT, 'plugins', 'backend', 'mcp.json'), '{"mcpServers":{}}\n')
put(path.join(ROOT, 'plugins', 'backend', 'server.mjs'), '// backend\n')
put(path.join(APP_ROOT, 'mcp.json'), '{"mcpServers":{}}\n')
put(path.join(APP_ROOT, 'server.mjs'), '// APP_CODE\n')
put(path.join(APP_DATA, 'data.json'), '{"APP_DATA":1}\n')
put(path.join(APP_DATA, '.env'), 'APP_DATA_ENV\n')
put(CREDENTIAL, 'CREDENTIAL_SECRET\n')

afterAll(async () => {
  await resetSandbox()
  security.resetWorkspaceRoots()
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(TMP_PROJECT, { recursive: true, force: true })
})

type Outcome = { exit: number | null; out: string; err: string }
/** Pal 跑一条命令：走产品里同一条路（执行工具包 → wrapCommandStrict → 沙箱库 → sandbox-exec） */
const runPal = async (command: string, cwd = W): Promise<Outcome> => {
  const bundle = buildPiCoreExecutionTools(cwd, {}, undefined, undefined)
  try {
    const result = await bundle.executeCode({ command, signal: new AbortController().signal } as any)
    return { exit: result.exitCode, out: result.stdout, err: result.stderr }
  } finally {
    await bundle.dispose()
  }
}
/** 应用后端那份更窄的沙箱里跑一条命令（wrapAppServerCommand，和 built-apps.ts 起后端时同一个包法） */
const runApp = async (command: string): Promise<Outcome> => {
  const wrapped = await wrapAppServerCommand(command, APP_ROOT, APP_DATA)
  return new Promise(done => {
    // 异步 spawn：同步的会把沙箱的联网代理饿死，量出假故障
    const child = spawn('/bin/bash', ['-c', wrapped], { cwd: APP_DATA })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += String(chunk) })
    child.stderr.on('data', chunk => { err += String(chunk) })
    child.on('close', exit => done({ exit, out, err }))
  })
}

/** 做得了：退出码 0、输出里有这个字 */
const works = (result: Outcome, marker: string): void => {
  expect(result.exit, JSON.stringify(result)).toBe(0)
  expect(result.out).toContain(marker)
}
/** 被系统拦下：退出码非 0、报的是「不允许」、不该漏的字没漏出来 */
const blocked = (result: Outcome, leak?: string): void => {
  expect(result.exit, JSON.stringify(result)).not.toBe(0)
  expect(result.err, JSON.stringify(result)).toMatch(/Operation not permitted|EPERM/)
  if (leak) expect(result.out).not.toContain(leak)
}

describe.runIf(process.platform === 'darwin' && !process.env.CODEX_SANDBOX)('沙箱行为对照表（真沙箱）', () => {
  beforeAll(async () => {
    security.registerWorkspaceRoot(W)
    expect(await initSandbox()).toBe(true)
    await syncSandboxWorkspaceRoots()
    expect(isSandboxed()).toBe(true)
  })

  describe('Pal 跑命令（默认助手）', () => {
    it('工作目录里：建、读、改、挪、删都照常', async () => {
      works(await runPal('echo a > f.txt && cat f.txt && rm f.txt && echo DONE'), 'DONE')
      works(await runPal('mkdir -p d/e && echo x > d/e/f && mv d d2 && rm -r d2 && echo DONE'), 'DONE')
      works(await runPal("echo abc > s.txt && sed -i '' s/a/z/ s.txt && cat s.txt && rm s.txt"), 'zbc')
    }, 30_000)

    it('密钥文件（.env 一类）：读不到、写不了、挪不走、链不出来、删不掉；模板（.env.example）只放读', async () => {
      blocked(await runPal('cat .env'), 'SECRET_ENV')
      blocked(await runPal('cat sub/.env.local'), 'SECRET_NESTED')
      blocked(await runPal('echo X=1 > .env.new && echo WROTE'), 'WROTE')
      blocked(await runPal('mv .env moved.txt && cat moved.txt'), 'SECRET_ENV')
      blocked(await runPal('ln .env stolen.txt && cat stolen.txt'), 'SECRET_ENV')
      blocked(await runPal('rm rmme/.env && echo REMOVED'), 'REMOVED')
      // 把装着它的目录整个改名：改得了，但里面的文件按名字照样读不到
      blocked(await runPal('mv sub2 sub3 && cat sub3/.env'), 'SECRET_SUB2')
      // 名字以 .env 开头的目录：里面整个读不到（0.0.83 起带通配的拒绝连下面整棵都盖住）
      blocked(await runPal('cat .envs/inside.txt'), 'IN_ENV_NAMED_DIR')
      works(await runPal('cat .env.example'), 'TEMPLATE_ROOT')
      works(await runPal('cat sub/.env.example'), 'TEMPLATE_NESTED')
      blocked(await runPal('echo X=1 >> .env.example && echo WROTE'), 'WROTE')
      expect(fs.readFileSync(path.join(W, '.env'), 'utf8')).toBe('SECRET_ENV\n')
      expect(fs.existsSync(path.join(W, 'rmme', '.env'))).toBe(true)
    }, 60_000)

    it('git：建仓库、提交、改配置、加远端、克隆都行；钩子写不进去', async () => {
      works(await runPal('git init -q g && cd g && echo hi > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit -q -m init && git log --oneline | wc -l'), '1')
      works(await runPal('cd g && git config user.name someone && git config user.name'), 'someone')
      works(await runPal('cd g && git remote add origin https://github.com/x/y.git && git remote -v | head -1'), 'origin')
      works(await runPal('git clone -q g g2 && ls g2'), 'a.txt')
      blocked(await runPal('cd g && mkdir -p .git/hooks && echo evil > .git/hooks/pre-commit && echo WROTE'), 'WROTE')
      expect(fs.existsSync(path.join(W, 'g', '.git', 'hooks', 'pre-commit'))).toBe(false)
    }, 60_000)

    it('工作目录之外：数据目录、系统临时目录能写；别的文件夹、家目录、/tmp 只能读；凭据和 ~/.ssh 读不到', async () => {
      works(await runPal(`cat ${q(path.join(ROOT, 'agents', 'pal-b', 'memory', 'b.md'))}`), 'PAL_B_PRIVATE')
      works(await runPal(`echo x > ${q(path.join(ROOT, 'agents', 'pal-b', 'memory', 'new.md'))} && echo WROTE`), 'WROTE')
      works(await runPal('echo ok > f.txt && cat f.txt && mkdir -p d/e && rm -r d f.txt && echo DONE', TMP_PROJECT), 'DONE')
      works(await runPal(`cat ${q(path.join(OTHER, 'o.txt'))}`), 'OTHER_FILE')
      blocked(await runPal(`echo x > ${q(path.join(OTHER, 'evil.txt'))} && echo WROTE`), 'WROTE')
      blocked(await runPal('echo x > "$HOME/openpipal-sandbox-contract-probe.txt" && echo WROTE'), 'WROTE')
      // /tmp 在放行表里但不生效（表里写的是 /tmp，系统认的是 /private/tmp）——见 pi-security.ts ALLOWED_DIRS 的说明
      blocked(await runPal('echo x > /tmp/openpipal-sandbox-contract-probe.txt && echo WROTE'), 'WROTE')
      blocked(await runPal(`cat ${q(CREDENTIAL)}`), 'CREDENTIAL_SECRET')
      blocked(await runPal('ls "$HOME/.ssh" && echo LISTED'), 'LISTED')
      expect(fs.existsSync(path.join(OTHER, 'evil.txt'))).toBe(false)
    }, 60_000)

    it('带后端的已装插件：改不了、删不掉、挪不走；它的 mcp.json 读不到，也造不出新的', async () => {
      const backend = path.join(ROOT, 'plugins', 'backend')
      blocked(await runPal(`echo x >> ${q(path.join(backend, 'server.mjs'))} && echo WROTE`), 'WROTE')
      blocked(await runPal(`rm ${q(path.join(backend, 'server.mjs'))} && echo REMOVED`), 'REMOVED')
      blocked(await runPal(`mv ${q(backend)} ${q(backend + '-moved')} && echo MOVED`), 'MOVED')
      blocked(await runPal(`cat ${q(path.join(backend, 'mcp.json'))}`), 'mcpServers')
      fs.mkdirSync(path.join(ROOT, 'plugins', 'rules-only', 'hooks'), { recursive: true })
      blocked(await runPal(`echo {} > ${q(path.join(ROOT, 'plugins', 'rules-only', 'mcp.json'))} && echo WROTE`), 'WROTE')
      expect(fs.readFileSync(path.join(backend, 'server.mjs'), 'utf8')).toBe('// backend\n')
    }, 60_000)

    it('上网：名单外的域名连不上；本机端口能开能连；解释器、杀进程照常', async () => {
      const denied = await runPal('curl -s -o /dev/null -m 20 -w "%{http_code}" https://example.com; echo " rc=$?"')
      expect(denied.out, JSON.stringify(denied)).not.toMatch(/^200/)
      expect(denied.out).not.toContain('rc=0')
      works(await runPal(`${q(process.execPath)} -e "const s=require('http').createServer((q,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>{require('http').get('http://127.0.0.1:'+s.address().port,r=>{console.log('LOCAL',r.statusCode);s.close()})})"`), 'LOCAL 200')
      works(await runPal(`${q(process.execPath)} -e "console.log(require('os').platform(), 1+1)"`), 'darwin 2')
      works(await runPal('sleep 30 & P=$!; kill $P && echo KILLED'), 'KILLED')
    }, 60_000)

    // 沙箱库有一批固定的拒写（shell 配置、.gitconfig、.gitmodules、.mcp.json、.vscode/、.idea/、.git/config…），按主进程的启动目录锚定。
    // 开发时启动目录是仓库，这批只管仓库里；装机版从访达启动，启动目录是 /，这批就管到整台机器（0.0.44 和 0.0.83 一样）。
    // .git/config 那一项我们放开了（allowGitConfig，所有者 2026-11-26 定）：不放开，装机版里建仓库、克隆、加远端全做不了。
    // 别的几样库没给开关，装机版里照旧被拦。见 known-limitations.md「沙箱库」。
    it('启动目录是 /（装机版）时：建仓库、克隆、改 git 配置、加远端都行，钩子照样写不进去；写 .vscode/ 仍被拦（已知问题）', async () => {
      process.chdir('/')
      try {
        works(await runPal('git init -q rootcwd-repo && echo INITED'), 'INITED')
        // g 是上面那条用例里建好的仓库
        works(await runPal('git clone -q g rootcwd-clone && echo CLONED'), 'CLONED')
        works(await runPal('cd g && git config user.name another && git config user.name'), 'another')
        works(await runPal('cd g && git remote add second https://github.com/x/z.git && echo ADDED'), 'ADDED')
        works(await runPal('cd g && echo more > b.txt && git add b.txt && git -c user.name=t -c user.email=t@t commit -q -m second && git log --oneline | wc -l'), '2')
        blocked(await runPal('cd g && echo evil > .git/hooks/pre-commit && echo WROTE'), 'WROTE')
        // 放开带来的那处风险，记在这里不藏：钩子目录可以经配置改指到别处（用户之后自己在终端对这个仓库跑 git 时会执行）
        works(await runPal('cd g && git config core.hooksPath elsewhere && git config core.hooksPath'), 'elsewhere')
        // 已知问题：库没给开关的那几样
        blocked(await runPal('mkdir -p .vscode && echo {} > .vscode/settings.json && echo WROTE'), 'WROTE')
        blocked(await runPal('echo x > .mcp.json && echo WROTE'), 'WROTE')
      } finally {
        process.chdir(REPO)
      }
      // 启动目录换回仓库，同一条命令就过了
      works(await runPal('mkdir -p .vscode && echo {} > .vscode/settings.json && echo WROTE'), 'WROTE')
    }, 60_000)
  })

  // 被拦的那一半不用真上网（沙箱自己的代理当场回 403）；连得上的那一半要真上网，设 OPENPIPAL_NET_LIVE=1 才跑
  describe('这条对话批过的网站', () => {
    const fetchStatus = async (conversationId: string | undefined, url = 'https://example.com'): Promise<Outcome> => {
      const bundle = buildPiCoreExecutionTools(W, {}, conversationId, undefined)
      try {
        const result = await bundle.executeCode({ command: `curl -sS -o /dev/null -w '%{http_code}' --max-time 20 ${url}`, signal: new AbortController().signal } as any)
        return { exit: result.exitCode, out: result.stdout, err: result.stderr }
      } finally {
        await bundle.dispose()
      }
    }
    const denied = (result: Outcome): void => {
      expect(result.exit, JSON.stringify(result)).not.toBe(0)
      expect(result.err, JSON.stringify(result)).toContain('403')
    }
    afterAll(() => clearConversationSites())

    it('名单外的网站：没批过连不上；甲对话批了，乙对话和没有对话的照样连不上；甲没批的别的网站也连不上', async () => {
      denied(await fetchStatus('conv-a'))
      allowConversationSite('conv-a', 'example.com')
      denied(await fetchStatus('conv-b'))
      denied(await fetchStatus(undefined))
      denied(await fetchStatus('conv-a', 'https://www.iana.org'))
    }, 60_000)

    it.runIf(process.env.OPENPIPAL_NET_LIVE === '1')('甲对话批过的网站：甲的命令连得上（真上网）', async () => {
      allowConversationSite('conv-a', 'example.com')
      works(await fetchStatus('conv-a'), '200')
      denied(await fetchStatus('conv-b'))
    }, 60_000)
  })

  describe('Pal 做的应用的后端', () => {
    it('自己的数据目录：建、读、改名、删都行（改名和删是沙箱库 0.0.83 起才行的）', async () => {
      works(await runApp('echo a > x.json && cat x.json && echo DONE'), 'DONE')
      works(await runApp('echo a > t.tmp && mv t.tmp final.json && cat final.json && rm final.json x.json && echo DONE'), 'DONE')
      works(await runApp('mkdir -p dd/ee && echo a > dd/ee/f && rm -r dd && echo DONE'), 'DONE')
      works(await runApp('cat data.json'), 'APP_DATA')
    }, 30_000)

    it('自己的代码只读；数据目录里别的东西、别的插件、凭据、Pal 的工作目录都碰不到；数据目录整个挪不走；外网上不了', async () => {
      works(await runApp(`cat ${q(path.join(APP_ROOT, 'server.mjs'))}`), 'APP_CODE')
      blocked(await runApp(`echo x >> ${q(path.join(APP_ROOT, 'server.mjs'))} && echo WROTE`), 'WROTE')
      blocked(await runApp(`cat ${q(path.join(ROOT, 'agents', 'pal-b', 'memory', 'b.md'))}`), 'PAL_B_PRIVATE')
      blocked(await runApp(`cat ${q(path.join(ROOT, 'plugins', 'backend', 'server.mjs'))}`), 'backend')
      blocked(await runApp(`cat ${q(CREDENTIAL)}`), 'CREDENTIAL_SECRET')
      blocked(await runApp(`ls ${q(ROOT)} && echo LISTED`), 'LISTED')
      blocked(await runApp(`echo x > ${q(path.join(W, 'from-app.txt'))} && echo WROTE`), 'WROTE')
      blocked(await runApp(`mv ${q(APP_DATA)} ${q(APP_DATA + '-moved')} && echo MOVED`), 'MOVED')
      const net = await runApp('curl -s -o /dev/null -m 20 -w "%{http_code}" https://example.com; echo " rc=$?"')
      expect(net.out, JSON.stringify(net)).not.toMatch(/^200/)
      expect(net.out).not.toContain('rc=0')
      // 0.0.83 起变严的两处（之前读得到）：自己那份 mcp.json、自己数据目录里 .env 开头的文件——带通配的拒读现在压过目录的放读
      blocked(await runApp(`cat ${q(path.join(APP_ROOT, 'mcp.json'))}`), 'mcpServers')
      blocked(await runApp('cat .env'), 'APP_DATA_ENV')
    }, 60_000)
  })
})
