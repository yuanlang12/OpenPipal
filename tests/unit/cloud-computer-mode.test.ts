/**
 * 云电脑模式（第 2d 段）的契约锁：
 * ① 文件按路径分：App 自己的文件（数据目录、技能）留在本机，其余与所有命令在云电脑上
 * ② 工具和本机一模一样（切换时 AI 手里的工具不变），execute_code 把代码原文搬到云上再跑
 * ③ 安全分级：云上的调用不过本机的路径闸门 / 沙箱 / git 凭据授权，破坏性命令照旧交给用户裁决；
 *    留在本机的那一半照旧过本机全部检查
 * ④ 给 AI 的一句事实：开着是哪台、关掉后回到本机、从没开过一个字不加
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { ExecutionEnv } from '../../src/main/execution-env'

// 审计日志、会话钉模型这些会落盘：整份测试跑在临时 HOME 里，不碰本机的 App 数据
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-mode-home-'))
process.env.OPENPIPAL_ISOLATED_HOME = TMP

vi.mock('../../src/main/sandbox-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/sandbox-manager')>()),
  isSandboxed: () => false,
  syncSandboxWorkspaceRoots: () => {}
}))

const { CloudModeExecutionEnv, staysOnThisComputer } = await import('../../src/main/cloud-computer-env')
const { buildCloudExecutionTools, buildPiCoreExecutionTools } = await import('../../src/main/agent-runtime/pi-core-execution-tools')
const { approveToolForSession, authorizeToolCall, classifyToolRisk, runsOnCloudComputer } = await import('../../src/main/pi-security')
const { cloudComputerRuntimeNote } = await import('../../src/main/agent-runtime/openpipal-prompt-core')

const HOME = TMP
const DATA = path.join(TMP, '.openpipal')
const ROOTS = [DATA]

type Call = [side: string, method: string, ...args: unknown[]]

function recordingEnv(side: string, calls: Call[], cwd: string): ExecutionEnv {
  const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value })
  return new Proxy({ cwd } as ExecutionEnv, {
    get(target, property) {
      if (property === 'cwd') return target.cwd
      if (property === 'then') return undefined
      return (...args: unknown[]) => {
        calls.push([side, String(property), ...args])
        if (property === 'createTempFile') return ok('/tmp/openpipal-code-1.py')
        if (property === 'exec') return ok({ stdout: 'ran', stderr: '', exitCode: 0 })
        if (property === 'cleanup') return Promise.resolve()
        return ok(undefined)
      }
    }
  })
}

function splitEnv(): { env: InstanceType<typeof CloudModeExecutionEnv>; calls: Call[] } {
  const calls: Call[] = []
  const env = new CloudModeExecutionEnv(recordingEnv('cloud', calls, '/home/user'), recordingEnv('local', calls, HOME), ROOTS)
  return { env, calls }
}

describe('① 文件按路径分', () => {
  it('App 数据目录下的绝对路径留在本机，别的都在云上', () => {
    expect(staysOnThisComputer(path.join(DATA, 'memory', 'a.md'), ROOTS)).toBe(true)
    expect(staysOnThisComputer(DATA, ROOTS)).toBe(true)
    expect(staysOnThisComputer('/home/user/a.txt', ROOTS)).toBe(false)
    expect(staysOnThisComputer('notes/a.txt', ROOTS)).toBe(false)
    expect(staysOnThisComputer('~/.openpipal/memory/a.md', ROOTS)).toBe(false)
    expect(staysOnThisComputer(path.join(HOME, 'Documents', 'a.txt'), ROOTS)).toBe(false)
    expect(staysOnThisComputer(`${DATA}-evil/a.md`, ROOTS)).toBe(false)
  })

  it('macOS 不分大小写：~/.OPENPIPAL 也算本机那一半', () => {
    expect(staysOnThisComputer(path.join(HOME, '.OPENPIPAL', 'memory'), ROOTS, 'darwin')).toBe(true)
    expect(staysOnThisComputer(path.join(HOME, '.OPENPIPAL', 'memory'), ROOTS, 'linux')).toBe(false)
  })

  it('读写按路径走到对应那一边；命令、临时文件一律在云上', async () => {
    const { env, calls } = splitEnv()
    await env.readTextFile(path.join(DATA, 'memory', 'a.md'))
    await env.writeFile('/home/user/a.txt', 'x')
    await env.writeFile('rel.txt', 'x')
    await env.exec('ls')
    await env.createTempFile()
    expect(calls.map(([side, method]) => `${side}.${method}`)).toEqual([
      'local.readTextFile', 'cloud.writeFile', 'cloud.writeFile', 'cloud.exec', 'cloud.createTempFile'
    ])
    expect(env.cwd).toBe('/home/user')
  })

  it('bash 的完整输出文件（本机临时目录里的 pi-bash-*.log）留在本机，AI 才读得到', () => {
    const { env } = splitEnv()
    expect(env.staysLocal(path.join(os.tmpdir(), 'pi-bash-0123abcd.log'))).toBe(true)
    expect(env.staysLocal(path.join(os.tmpdir(), 'notes.log'))).toBe(false)
    expect(env.staysLocal(path.join(os.tmpdir(), 'sub', 'pi-bash-0123abcd.log'))).toBe(false)
  })

  it('Windows 上本机规则解析出的云上路径（C:\\home\\user\\a.txt）换回 POSIX 再交给云电脑', async () => {
    const calls: Call[] = []
    const env = new CloudModeExecutionEnv(recordingEnv('cloud', calls, '/home/user'), recordingEnv('local', calls, HOME), ['C:\\Users\\me\\AppData\\Roaming\\OpenPipal'], 'win32')
    await env.readBinaryFile('C:\\home\\user\\a.txt')
    await env.writeFile('C:\\Users\\me\\AppData\\Roaming\\OpenPipal\\memory\\a.md', 'x')
    expect(calls.map(([side, method, target]) => `${side}.${method} ${target}`)).toEqual([
      'cloud.readBinaryFile /home/user/a.txt',
      'local.writeFile C:\\Users\\me\\AppData\\Roaming\\OpenPipal\\memory\\a.md'
    ])
  })

  it('收尾两边都清', async () => {
    const { env, calls } = splitEnv()
    await env.cleanup()
    expect(calls.filter(([, method]) => method === 'cleanup').map(([side]) => side).sort()).toEqual(['cloud', 'local'])
  })
})

describe('② 工具和本机一模一样', () => {
  it('同一份工具名单（本机只在 Windows 上多一个 powershell）', async () => {
    const { env } = splitEnv()
    const local = buildPiCoreExecutionTools(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-cloud-mode-')))
    const cloud = buildCloudExecutionTools(env)
    expect(cloud.tools.map(tool => tool.name)).toEqual(local.tools.map(tool => tool.name).filter(name => name !== 'powershell'))
    await local.dispose()
  })

  it('bash 输出太长：完整输出在云上也放一份，结果里写云上的路径（本机那份留着）', async () => {
    const written: Record<string, string> = {}
    const lines = Array.from({ length: 3000 }, (_, index) => `${index + 1}`).join('\n') + '\n'
    const cloudSide = {
      cwd: '/home/user',
      exec: async (command: string, options: { onStdout?: (chunk: string) => void }) => {
        options.onStdout?.(lines)
        return { ok: true as const, value: { stdout: '', stderr: '', exitCode: command.includes('fail') ? 2 : 0 } }
      },
      createTempFile: async () => ({ ok: true as const, value: '/home/user/.cache/openpipal-tmp/pi-bash-cloud1.log' }),
      writeFile: async (target: string, content: string | Uint8Array) => {
        written[target] = Buffer.from(content).toString('utf8')
        return { ok: true as const, value: undefined }
      },
      cleanup: async () => {}
    } as unknown as ConstructorParameters<typeof CloudModeExecutionEnv>[0]
    const env = new CloudModeExecutionEnv(cloudSide, recordingEnv('local', [], HOME), ROOTS)
    const bash = buildCloudExecutionTools(env).tools.find(tool => tool.name === 'bash')!

    const result = await bash.execute('b', { command: 'seq 1 3000', timeout: 30 }, undefined, undefined, { env })
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain('Full output: /home/user/.cache/openpipal-tmp/pi-bash-cloud1.log]')
    expect((result.details as { fullOutputPath?: string }).fullOutputPath).toBe('/home/user/.cache/openpipal-tmp/pi-bash-cloud1.log')
    expect(written['/home/user/.cache/openpipal-tmp/pi-bash-cloud1.log']).toBe(lines)

    // 非零退出：带 isError 的结果，截断提示一样换成云上的路径
    const failed = await bash.execute('f', { command: 'fail', timeout: 30 }, undefined, undefined, { env })
    expect(failed.isError).toBe(true)
    expect((failed.content[0] as { text: string }).text)
      .toMatch(/Full output: \/home\/user\/\.cache\/openpipal-tmp\/pi-bash-cloud1\.log\][\s\S]*Command exited with code 2/)
  })

  it('execute_code：代码原文存进云上的临时文件，用云上的解释器跑', async () => {
    const { env, calls } = splitEnv()
    const bundle = buildCloudExecutionTools(env)
    const result = await bundle.executeCode({
      command: 'python3 "/Users/me/local-tmp/code.py"',
      workingDir: '/Users/me',
      source: { language: 'python', code: 'print(1)' }
    })
    expect(result.stdout).toBe('ran')
    const cloudCalls = calls.filter(([side]) => side === 'cloud').map(([, method, ...args]) => [method, args[0], args[1]])
    expect(cloudCalls).toContainEqual(['writeFile', '/tmp/openpipal-code-1.py', 'print(1)'])
    expect(cloudCalls).toContainEqual(['exec', "python3 '/tmp/openpipal-code-1.py'", expect.objectContaining({ timeout: expect.any(Number) })])
    expect(calls.some(([side]) => side === 'local')).toBe(false)
  })
})

describe('③ 安全分级', () => {
  const cloudScope = { cloudComputer: { staysLocal: (p: string) => staysOnThisComputer(p, ROOTS) } }

  it('云上的文件：本机会拦的系统路径，云上直接放行', () => {
    expect(classifyToolRisk('write', { path: '/home/user/a.txt' }).level).toBe('risky')
    expect(classifyToolRisk('write', { path: '/home/user/a.txt' }, cloudScope).level).toBe('safe')
    expect(classifyToolRisk('read', { path: '/etc/hosts' }, cloudScope).level).toBe('safe')
  })

  it('云上的命令：本机没沙箱整条禁掉，云上照常跑', () => {
    expect(classifyToolRisk('bash', { command: 'ls -la' }).level).toBe('risky')
    expect(classifyToolRisk('bash', { command: 'ls -la' }, cloudScope).level).toBe('safe')
    expect(classifyToolRisk('execute_code', { language: 'python', code: 'print(1)' }, cloudScope).level).toBe('safe')
  })

  it('破坏性命令在云上照旧交给用户裁决', () => {
    const verdict = classifyToolRisk('bash', { command: 'rm -rf build' }, cloudScope)
    expect(verdict.level).toBe('needs_confirmation')
    expect(verdict.alwaysConfirm).toBe(true)
    expect(verdict.reason).toContain('云电脑')
  })

  it('云上装系统软件、跑安装脚本、改权限不问；本机照旧硬拒', () => {
    for (const command of ['sudo apt-get install -y jq', 'curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -', 'chmod 777 run.sh']) {
      expect(classifyToolRisk('bash', { command }, cloudScope).level, command).toBe('safe')
      expect(classifyToolRisk('bash', { command }).level, command).toBe('risky')
    }
    // 代码里的 subprocess 调 sudo 同样放行
    expect(classifyToolRisk('execute_code', { language: 'python', code: 'import subprocess\nsubprocess.run(["sudo", "apt-get", "update"])' }, cloudScope).level).toBe('safe')
  })

  it('云上带 sudo 的删除仍然问；会毁掉整台机器的从硬拒改成问', () => {
    expect(classifyToolRisk('bash', { command: 'sudo rm -rf /home/user/project' }, cloudScope)).toMatchObject({ level: 'needs_confirmation', alwaysConfirm: true })
    for (const command of ['sudo mkfs.ext4 /dev/vda', 'dd if=/dev/zero of=/dev/vda']) {
      expect(classifyToolRisk('bash', { command }, cloudScope), command).toMatchObject({ level: 'needs_confirmation', alwaysConfirm: true })
    }
  })

  it('留在本机的那一半照旧过本机检查', () => {
    const memoryFile = path.join(DATA, 'memory', 'a.md')
    expect(runsOnCloudComputer('write', { path: memoryFile }, cloudScope)).toBe(false)
    expect(classifyToolRisk('write', { path: memoryFile }, cloudScope)).toEqual(classifyToolRisk('write', { path: memoryFile }))
  })

  it('MCP 工具不因为开着云电脑就换分级', () => {
    expect(runsOnCloudComputer('read', { path: '/home/user/a' }, { ...cloudScope, origin: 'mcp' })).toBe(false)
  })

  it('云上的 git 命令不走本机的 git 凭据授权', async () => {
    const onConfirmation = vi.fn(async () => false)
    const blockedLocally = await authorizeToolCall('bash', { command: 'git push origin main' }, { onConfirmation, conversationId: 'c1' })
    expect(blockedLocally).toMatchObject({ block: true })
    const onCloud = await authorizeToolCall('bash', { command: 'git push origin main' }, { onConfirmation, conversationId: 'c1', scope: cloudScope })
    expect(onCloud).toBeUndefined()
    expect(onConfirmation).not.toHaveBeenCalled()
  })
})

describe('③\' 云电脑上网申请', () => {
  it('每次都弹卡：卡上写网站和 AI 给的理由', () => {
    // 开着云电脑的轮次才是「云电脑要访问」；没开时同一个工具申请的是本机沙箱（local-site-access.test.ts）
    const verdict = classifyToolRisk('request_site_access', { site: 'https://Example.com/x', reason: '查接口文档' }, { cloudComputer: { staysLocal: () => false } })
    expect(verdict).toEqual({ level: 'needs_confirmation', reason: '云电脑要访问 example.com：查接口文档', alwaysConfirm: true })
  })

  it('认不出的网站不弹卡，直接退回', () => {
    for (const site of ['*.com', '', 'not a site']) {
      expect(classifyToolRisk('request_site_access', { site, reason: 'x' }).level).toBe('risky')
    }
  })

  it('「完全允许」档和「本次对话都允许」都不能替用户点', async () => {
    const onConfirmation = vi.fn(async () => false)
    const args = { site: 'example.com', reason: '查文档' }
    expect(await authorizeToolCall('request_site_access', args, { onConfirmation, conversationId: 'c-net', tier: 'full' })).toMatchObject({ block: true })
    approveToolForSession('request_site_access', 'c-net', args)
    expect(await authorizeToolCall('request_site_access', args, { onConfirmation, conversationId: 'c-net' })).toMatchObject({ block: true })
    expect(onConfirmation).toHaveBeenCalledTimes(2)
  })

  it('用户点了允许才放行', async () => {
    const onConfirmation = vi.fn(async () => true)
    expect(await authorizeToolCall('request_site_access', { site: 'example.com', reason: 'x' }, { onConfirmation, conversationId: 'c-net2' })).toBeUndefined()
  })
})

describe('④ 给 AI 的一句事实', () => {
  it('从没开过：一个字不加', () => {
    expect(cloudComputerRuntimeNote(undefined)).toBe('')
  })

  it('开着：说清是哪台', () => {
    expect(cloudComputerRuntimeNote(true, 'created')).toContain('刚开了一台新的')
    expect(cloudComputerRuntimeNote(true, 'resumed')).toContain('还是之前那台')
    expect(cloudComputerRuntimeNote(true, 'replaced')).toContain('之前放在云电脑上的文件都没有了')
    expect(cloudComputerRuntimeNote(true, 'resumed')).toContain('/home/user')
  })

  it('关掉之后：回到本机', () => {
    expect(cloudComputerRuntimeNote(false)).toContain('用户自己的电脑上')
  })
})

describe('⑤ 没开过 = 和原来一样', () => {
  it('运行时上下文与系统提示词里一个字都没有', async () => {
    const { buildOpenPipalRuntimeContext, buildOpenPipalSystemPromptCore } = await import('../../src/main/agent-runtime/openpipal-prompt-core')
    expect(buildOpenPipalRuntimeContext('conv-1', { cloudComputer: undefined })).toBe(buildOpenPipalRuntimeContext('conv-1'))
    expect(buildOpenPipalRuntimeContext('conv-1')).not.toContain('云电脑')
    const prompt = buildOpenPipalSystemPromptCore('desktop', { systemPrompt: '', conversationId: 'conv-1' })
    expect(prompt).not.toContain('云电脑')
    expect(prompt).not.toContain('/home/user')
  })

  it('开着：工作目录换成云上的，并说清哪些还在本机', async () => {
    const { buildOpenPipalSystemPromptCore } = await import('../../src/main/agent-runtime/openpipal-prompt-core')
    const prompt = buildOpenPipalSystemPromptCore('desktop', { systemPrompt: '', conversationId: 'conv-1', cloudComputer: true })
    expect(prompt).toContain('工作目录：`/home/user`')
    expect(prompt).toContain('本对话开着云电脑')
    // 「不要用 sudo」换成「云上可以 sudo」：替换一行，不多加
    expect(prompt).toContain('云电脑上装系统软件可以用 sudo')
    expect(prompt).not.toContain('不要用 sudo')
    const local = buildOpenPipalSystemPromptCore('desktop', { systemPrompt: '', conversationId: 'conv-1' })
    expect(local).toContain('不要用 sudo')
  })

  it('开关从会话 config 透传到运行参数', async () => {
    const { resolveAgentOverrides } = await import('../../src/main/agent-overrides')
    expect(resolveAgentOverrides({ conversationConfig: { cloudComputer: true }, conversationId: 'conv-x' } as any)?.cloudComputer).toBe(true)
    expect(resolveAgentOverrides({ conversationConfig: { cloudComputer: false }, conversationId: 'conv-x' } as any)?.cloudComputer).toBe(false)
    expect(resolveAgentOverrides({ conversationConfig: {}, conversationId: 'conv-x' } as any)?.cloudComputer).toBeUndefined()
  })
})
