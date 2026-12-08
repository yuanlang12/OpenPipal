/**
 * 云电脑执行环境的契约锁（假机器，不联网）：
 * ① 路径：相对路径落在云端 cwd，~ 展开到云端家目录，不碰本机路径
 * ② 文件：读写、追加、元信息、目录列表；服务商错误翻成 Pi 的文件错误码
 * ③ 命令：非零退出不是错误；超时 / 取消 / 输出超限 / 回调异常都会杀掉云端进程；本机环境变量一个都不带
 * ④ AI 手里的 write / edit / read / bash（来自 Pi 编码助手、绑在执行环境上）能直接跑在这个环境上
 */
import { describe, it, expect } from 'vitest'
import { Buffer } from 'node:buffer'
import { createEnvEditTool, createEnvReadTool, createEnvShellTool, createEnvWriteTool } from '../../src/main/coding-agent-tools'
import { processPiCoreReadImage } from '../../src/main/agent-runtime/pi-core-read-image'
import { CloudExecutionEnv, type CloudEntry, type CloudMachine, type CloudProcess } from '../../src/main/cloud-computer-env'

const POLICY = {
  defaultTimeoutSeconds: 120,
  maxTimeoutSeconds: 600,
  maxCaptureBytesPerStream: 128 * 1024,
  maxTotalOutputBytes: 8 * 1024 * 1024
}

type Script = { stdout?: string[]; stderr?: string[]; exitCode?: number; hang?: boolean }
type StartCall = { command: string; cwd: string; env?: Record<string, string> }

function named(name: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  return error
}

class FakeMachine implements CloudMachine {
  home = '/home/user'
  files = new Map<string, Uint8Array>()
  dirs = new Set(['/', '/home', '/home/user', '/tmp'])
  starts: StartCall[] = []
  kills = 0
  script: (command: string) => Script = () => ({})
  failStart?: Error

  async readText(filePath: string): Promise<string> {
    return Buffer.from(await this.readBytes(filePath)).toString('utf8')
  }
  async readBytes(filePath: string): Promise<Uint8Array> {
    if (this.dirs.has(filePath)) throw new Error(`read ${filePath}: is a directory`)
    const data = this.files.get(filePath)
    if (!data) throw named('FileNotFoundError', `file not found: ${filePath}`)
    return data
  }
  async write(filePath: string, data: string | Uint8Array): Promise<void> {
    this.files.set(filePath, typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
  }
  async list(dirPath: string): Promise<CloudEntry[]> {
    if (!this.dirs.has(dirPath)) throw named('FileNotFoundError', `dir not found: ${dirPath}`)
    return [...this.files.keys()]
      .filter(p => p.startsWith(`${dirPath}/`) && !p.slice(dirPath.length + 1).includes('/'))
      .map(p => ({ name: p.slice(dirPath.length + 1), path: p, type: 'file' as const, size: this.files.get(p)!.byteLength }))
  }
  async info(filePath: string): Promise<CloudEntry> {
    if (this.dirs.has(filePath)) return { name: filePath.split('/').pop() || '/', path: filePath, type: 'dir', size: 4096 }
    const data = await this.readBytes(filePath)
    return { name: filePath.split('/').pop()!, path: filePath, type: 'file', size: data.byteLength, modifiedTime: new Date(1_700_000_000_000) }
  }
  async exists(filePath: string): Promise<boolean> {
    return this.files.has(filePath) || this.dirs.has(filePath)
  }
  async makeDir(dirPath: string): Promise<void> {
    this.dirs.add(dirPath)
  }
  async rename(from: string, to: string): Promise<void> {
    const data = await this.readBytes(from)
    this.files.delete(from)
    this.files.set(to, data)
  }
  async start(command: string, options: Parameters<CloudMachine['start']>[1]): Promise<CloudProcess> {
    this.starts.push({ command, cwd: options.cwd, env: options.env })
    if (this.failStart) throw this.failStart
    const script = this.script(command)
    let finish!: (value: { exitCode: number }) => void
    const finished = new Promise<{ exitCode: number }>(resolve => { finish = resolve })
    queueMicrotask(() => {
      for (const chunk of script.stdout ?? []) options.onStdout(chunk)
      for (const chunk of script.stderr ?? []) options.onStderr(chunk)
      if (!script.hang) finish({ exitCode: script.exitCode ?? 0 })
    })
    return {
      wait: () => finished,
      kill: async () => {
        this.kills += 1
        finish({ exitCode: 137 })
      }
    }
  }
}

function setup(cwd?: string): { machine: FakeMachine; env: CloudExecutionEnv } {
  const machine = new FakeMachine()
  return { machine, env: new CloudExecutionEnv(machine, POLICY, cwd) }
}

describe('路径', () => {
  it('相对路径落在云端 cwd，~ 展开到云端家目录', async () => {
    const { env } = setup('/home/user/project')
    expect(env.cwd).toBe('/home/user/project')
    expect(await env.absolutePath('src/a.ts')).toEqual({ ok: true, value: '/home/user/project/src/a.ts' })
    expect(await env.absolutePath('../b')).toEqual({ ok: true, value: '/home/user/b' })
    expect(await env.absolutePath('~')).toEqual({ ok: true, value: '/home/user' })
    expect(await env.absolutePath('~/notes.md')).toEqual({ ok: true, value: '/home/user/notes.md' })
    expect(await env.absolutePath('/etc//hosts')).toEqual({ ok: true, value: '/etc/hosts' })
    expect(await env.absolutePath('file:///tmp/a%20b.txt')).toEqual({ ok: true, value: '/tmp/a b.txt' })
  })

  it('不传 cwd 时默认在云端家目录', () => {
    expect(setup().env.cwd).toBe('/home/user')
  })
})

describe('文件', () => {
  it('写进去读出来：文本、二进制、按行', async () => {
    const { env, machine } = setup()
    expect((await env.writeFile('a.txt', '第一行\n第二行\n第三行\n')).ok).toBe(true)
    expect(machine.files.has('/home/user/a.txt')).toBe(true)
    expect(await env.readTextFile('a.txt')).toEqual({ ok: true, value: '第一行\n第二行\n第三行\n' })
    expect(await env.readTextLines('a.txt', { maxLines: 2 })).toEqual({ ok: true, value: ['第一行', '第二行'] })
    await env.writeFile('/tmp/b.bin', new Uint8Array([0, 255, 7]))
    const binary = await env.readBinaryFile('/tmp/b.bin')
    expect(binary.ok && Array.from(binary.value)).toEqual([0, 255, 7])
  })

  it('元信息与目录列表用云端路径', async () => {
    const { env } = setup()
    await env.writeFile('x.md', 'hi')
    expect(await env.fileInfo('x.md')).toEqual({
      ok: true,
      value: { name: 'x.md', path: '/home/user/x.md', kind: 'file', size: 2, mtimeMs: 1_700_000_000_000 }
    })
    const dir = await env.fileInfo('.')
    expect(dir.ok && dir.value.kind).toBe('directory')
    const listed = await env.listDir('.')
    expect(listed.ok && listed.value.map(f => f.path)).toEqual(['/home/user/x.md'])
    expect(await env.exists('x.md')).toEqual({ ok: true, value: true })
    expect(await env.exists('nope')).toEqual({ ok: true, value: false })
  })

  it('服务商错误翻成 Pi 的错误码；认不出的不猜', async () => {
    const { env, machine } = setup()
    const missing = await env.readTextFile('missing.txt')
    expect(!missing.ok && missing.error.code).toBe('not_found')
    expect(!missing.ok && missing.error.path).toBe('/home/user/missing.txt')
    const directory = await env.readTextFile('/tmp')
    expect(!directory.ok && directory.error.code).toBe('is_directory')
    machine.readBytes = async () => { throw new Error('open /root/x: permission denied') }
    const denied = await env.readBinaryFile('/root/x')
    expect(!denied.ok && denied.error.code).toBe('permission_denied')
    machine.readBytes = async () => { throw named('SandboxNotFoundError', 'sandbox gone') }
    const gone = await env.readBinaryFile('a')
    expect(!gone.ok && gone.error.code).toBe('unknown')
  })

  it('追加写走云端 base64 追加，一块一次往返，并建好上级目录', async () => {
    const { env, machine } = setup()
    expect((await env.appendFile('logs/out.log', '你好 abc')).ok).toBe(true)
    expect(machine.starts).toHaveLength(1)
    const { command } = machine.starts[0]
    expect(command).toContain("mkdir -p -- '/home/user/logs'")
    expect(command).toContain(">> '/home/user/logs/out.log'")
    const encoded = /printf %s '([A-Za-z0-9+/=]+)'/.exec(command)?.[1]
    expect(Buffer.from(encoded!, 'base64').toString('utf8')).toBe('你好 abc')

    machine.starts = []
    await env.appendFile('big.log', Buffer.alloc(100 * 1024, 1))
    expect(machine.starts).toHaveLength(3)
  })

  it('canonicalPath 用 realpath；文件不存在是 not_found（写新文件时 Pi 靠这个退回绝对路径）', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ stdout: ['/home/user/real.txt\n'] })
    expect(await env.canonicalPath('link.txt')).toEqual({ ok: true, value: '/home/user/real.txt' })
    expect(machine.starts[0].command).toBe("realpath -e -- '/home/user/link.txt'")
    machine.script = () => ({ stderr: ["realpath: /home/user/new.txt: No such file or directory\n"], exitCode: 1 })
    const missing = await env.canonicalPath('new.txt')
    expect(!missing.ok && missing.error.code).toBe('not_found')
  })

  it('删除、非递归建目录、临时文件都用云端 coreutils，路径加引号', async () => {
    const { env, machine } = setup()
    await env.remove("it's here", { recursive: true, force: true })
    expect(machine.starts[0].command).toBe("rm -r -f -- '/home/user/it'\\''s here'")
    await env.createDir('solo', { recursive: false })
    expect(machine.starts[1].command).toBe("mkdir -- '/home/user/solo'")
    machine.script = () => ({ stdout: ['/home/user/.cache/openpipal-tmp/bash-abc123.log\n'] })
    expect(await env.createTempFile({ prefix: 'bash-', suffix: '.log' })).toEqual({ ok: true, value: '/home/user/.cache/openpipal-tmp/bash-abc123.log' })
    // 不放 /tmp：那里命令建的文件，文件接口写不进去（真机撞过）
    expect(machine.starts[2].command).toBe("mkdir -p -- '/home/user/.cache/openpipal-tmp' && mktemp --suffix='.log' -- '/home/user/.cache/openpipal-tmp/bash-XXXXXX'")
  })
})

describe('命令', () => {
  it('非零退出码照实返回，不当成错误；cwd 落在云端，环境变量只带显式给的', async () => {
    const { env, machine } = setup('/home/user/project')
    machine.script = () => ({ stdout: ['out\n'], stderr: ['warn\n'], exitCode: 3 })
    expect(await env.exec('make', { cwd: 'sub' })).toEqual({ ok: true, value: { stdout: 'out\n', stderr: 'warn\n', exitCode: 3 } })
    expect(machine.starts[0]).toEqual({ command: 'make', cwd: '/home/user/project/sub', env: undefined })
    await env.exec('echo $FOO', { env: { FOO: 'bar' } })
    expect(machine.starts[1].env).toEqual({ FOO: 'bar' })
  })

  it('时限不合法直接拒绝，不开云端进程', async () => {
    const { env, machine } = setup()
    const tooLong = await env.exec('sleep 1', { timeout: 601 })
    expect(!tooLong.ok && tooLong.error.message).toBe('Invalid timeout: OpenPipal allows at most 600 seconds')
    const invalid = await env.exec('sleep 1', { timeout: 0 })
    expect(!invalid.ok && invalid.error.code).toBe('timeout')
    expect(machine.starts).toHaveLength(0)
  })

  it('超时：杀掉云端进程并报 timeout', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ hang: true })
    const result = await env.exec('sleep 999', { timeout: 0.05 })
    expect(!result.ok && result.error.code).toBe('timeout')
    expect(!result.ok && result.error.message).toBe('timeout:0.05')
    expect(machine.kills).toBe(1)
  })

  it('取消：杀掉云端进程并报 aborted；已取消的信号不开进程', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ hang: true })
    const controller = new AbortController()
    const pending = env.exec('sleep 999', { abortSignal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()
    const result = await pending
    expect(!result.ok && result.error.code).toBe('aborted')
    expect(machine.kills).toBe(1)

    const before = machine.starts.length
    const already = await env.exec('echo', { abortSignal: AbortSignal.abort() })
    expect(!already.ok && already.error.code).toBe('aborted')
    expect(machine.starts.length).toBe(before)
  })

  it('输出总量超限：杀进程，报 unknown 并写明上限', async () => {
    const machine = new FakeMachine()
    const env = new CloudExecutionEnv(machine, { ...POLICY, maxTotalOutputBytes: 10 }, '/home/user')
    machine.script = () => ({ stdout: ['0123456789abcdef'], hang: true })
    const result = await env.exec('yes')
    expect(!result.ok && result.error.code).toBe('unknown')
    expect(!result.ok && result.error.message).toContain('limit of 10 bytes')
    expect(machine.kills).toBe(1)
  })

  it('输出回调抛错：杀进程，报 callback_error', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ stdout: ['x'], hang: true })
    const result = await env.exec('cat', { onStdout: () => { throw new Error('ui gone') } })
    expect(!result.ok && result.error.code).toBe('callback_error')
    expect(machine.kills).toBe(1)
  })

  it('云端开不了进程：报 spawn_error，带上原因', async () => {
    const { env, machine } = setup()
    machine.failStart = new Error('sandbox is paused')
    const result = await env.exec('ls')
    expect(!result.ok && result.error.code).toBe('spawn_error')
    expect(!result.ok && result.error.message).toContain('sandbox is paused')
  })

  it('cleanup 结束还在跑的命令，之后的命令一律 aborted；云电脑本身不动', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ hang: true })
    const pending = env.exec('sleep 999')
    await new Promise(resolve => setTimeout(resolve, 10))
    await env.cleanup()
    const result = await pending
    expect(!result.ok && result.error.code).toBe('aborted')
    expect(machine.kills).toBe(1)
    const after = await env.exec('echo')
    expect(!after.ok && after.error.code).toBe('aborted')
  })
})

describe('文件与命令工具直接跑在云端环境上', () => {
  it('write → edit → read → bash', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ stdout: ['hello from cloud\n'] })
    const options = { expandHomeInEnv: true }
    const write = createEnvWriteTool(env, options)
    await write.execute('w', { path: 'app/hello.py', content: 'print("hi")\n' })
    expect(Buffer.from(machine.files.get('/home/user/app/hello.py')!).toString()).toBe('print("hi")\n')

    const edit = createEnvEditTool(env, options)
    await edit.execute('e', { path: 'app/hello.py', edits: [{ oldText: '"hi"', newText: '"云电脑"' }] })
    expect(Buffer.from(machine.files.get('/home/user/app/hello.py')!).toString()).toBe('print("云电脑")\n')

    const read = createEnvReadTool(env, processPiCoreReadImage, options)
    const readResult = await read.execute('r', { path: 'app/hello.py' })
    expect(JSON.stringify(readResult.content)).toContain('云电脑')

    const bash = createEnvShellTool(env)
    const bashResult = await bash.execute('b', { command: 'python3 app/hello.py', timeout: 30 })
    expect(JSON.stringify(bashResult.content)).toContain('hello from cloud')
    expect(machine.starts.at(-1)).toMatchObject({ command: 'python3 app/hello.py', cwd: '/home/user' })
  })

  it('~ 是云端的家目录，不是本机的', async () => {
    const { env, machine } = setup('/home/user/project')
    const options = { expandHomeInEnv: true }
    await createEnvWriteTool(env, options).execute('w', { path: '~/notes.md', content: 'a\n' })
    expect(Buffer.from(machine.files.get('/home/user/notes.md')!).toString()).toBe('a\n')
    const readResult = await createEnvReadTool(env, processPiCoreReadImage, options).execute('r', { path: '~/notes.md' })
    expect(JSON.stringify(readResult.content)).toContain('a')
    await createEnvEditTool(env, options).execute('e', { path: '~/notes.md', edits: [{ oldText: 'a', newText: 'b' }] })
    expect(Buffer.from(machine.files.get('/home/user/notes.md')!).toString()).toBe('b\n')
  })

  it('读写改用的是云电脑自己解析出来的路径，不是文件工具按本机规则拼的那个（本机是 Windows 时会拼成 C:\\home\\user\\…）', async () => {
    const { env, machine } = setup()
    // 让两种解析分得开：云电脑把路径解析到 /mnt/real 下，工具自己拼的会是 /home/user/app/hello.py
    const elsewhere = new Proxy(env, {
      get: (target, key) => key === 'absolutePath'
        ? async (requested: string) => ({ ok: true, value: `/mnt/real/${requested.split('/').pop()}` })
        : Reflect.get(target, key)
    })
    const options = { expandHomeInEnv: true }
    await createEnvWriteTool(elsewhere, options).execute('w', { path: 'app/hello.py', content: 'print("hi")\n' })
    expect([...machine.files.keys()]).toEqual(['/mnt/real/hello.py'])
    await createEnvEditTool(elsewhere, options).execute('e', { path: 'app/hello.py', edits: [{ oldText: 'hi', newText: 'hello' }] })
    expect(Buffer.from(machine.files.get('/mnt/real/hello.py')!).toString()).toBe('print("hello")\n')
    const read = await createEnvReadTool(elsewhere, processPiCoreReadImage, options).execute('r', { path: 'app/hello.py' })
    expect(JSON.stringify(read.content)).toContain('print(\\"hello\\")')
  })

  it('bash 只带执行环境自己的变量（这里一个都不带），不带本机的 process.env', async () => {
    const { env, machine } = setup()
    machine.script = () => ({ stdout: ['ok\n'] })
    await createEnvShellTool(env).execute('b', { command: 'env', timeout: 30 })
    expect(machine.starts.at(-1)?.env).toBeUndefined()
  })
})
