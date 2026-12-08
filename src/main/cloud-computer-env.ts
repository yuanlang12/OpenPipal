/**
 * 云电脑上的执行环境：Pi `ExecutionEnv` 的云端实现。AI 的 read / write / edit / bash 落在云电脑上，
 * 本机一个字节都不碰——也就没有本机沙箱、工作目录闸门、git 凭据这些本机才需要的东西：
 * 命令只带调用方显式给的环境变量，本机的环境变量与凭据一样都不上云。
 *
 * 服务商差异收在 `CloudMachine` 这一层（E2B 的适配在文件末尾；阿里云接进来时再写一份），
 * 执行环境本身只认这个小接口，所以单测用假机器就能覆盖全部语义。
 */
import os from 'node:os'
import path from 'node:path'
import {
  ExecutionError,
  FileError,
  type ExecutionEnv,
  type FileErrorCode,
  type FileInfo,
  type Result,
  type ShellExecOptions
} from './execution-env'
import type { Sandbox as E2BDesktopSandbox } from '@e2b/desktop'
import { OpenPipalBoundedOutputCapture } from './bounded-output-capture'
import type { OpenPipalExecutionPolicy } from './openpipal-execution-env'

const posix = path.posix

export interface CloudEntry {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink'
  size: number
  modifiedTime?: Date
  symlinkTarget?: string
}

export interface CloudProcess {
  /** 进程结束后的退出码；非零退出不抛错。 */
  wait(): Promise<{ exitCode: number }>
  kill(): Promise<void>
}

/** 云电脑的最小能力面。出错直接抛（带服务商的错误名），由执行环境统一翻译。 */
export interface CloudMachine {
  /** 云端用户的家目录，`~` 展开到这里 */
  home: string
  readText(filePath: string, signal?: AbortSignal): Promise<string>
  readBytes(filePath: string, signal?: AbortSignal): Promise<Uint8Array>
  write(filePath: string, data: string | Uint8Array, signal?: AbortSignal): Promise<void>
  list(dirPath: string, signal?: AbortSignal): Promise<CloudEntry[]>
  info(filePath: string, signal?: AbortSignal): Promise<CloudEntry>
  exists(filePath: string, signal?: AbortSignal): Promise<boolean>
  /** 递归创建，已存在不报错 */
  makeDir(dirPath: string, signal?: AbortSignal): Promise<void>
  rename(from: string, to: string, signal?: AbortSignal): Promise<void>
  start(command: string, options: {
    cwd: string
    env?: Record<string, string>
    timeoutMs: number
    onStdout(chunk: string): void
    onStderr(chunk: string): void
  }): Promise<CloudProcess>
}

type ExecValue = { stdout: string; stderr: string; exitCode: number }
type TerminationReason = 'aborted' | 'timeout' | 'callback_error' | 'output_limit'

/** 文件系统辅助命令（realpath / rm / mktemp）的时限，秒 */
const HELPER_TIMEOUT_SECONDS = 30
/** 服务商那边的命令时限只做兜底，真正的时限由这里的计时器执行 */
const PROVIDER_TIMEOUT_GRACE_MS = 30_000
/** 追加写每块的原始字节数：base64 后约 64KB，远低于 Linux 单个参数 128KB 的上限 */
const APPEND_PIECE_BYTES = 48 * 1024

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let bytes = 0
  let output = ''
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > maxBytes) break
    output += character
    bytes += characterBytes
  }
  return output
}

function aborted<T>(): Result<T, ExecutionError> {
  return { ok: false, error: new ExecutionError('aborted', 'aborted') }
}

/** 服务商的错误按错误名与措辞归到 Pi 的文件错误码；认不出的一律 unknown，不猜。 */
function toFileError(error: unknown, filePath: string): FileError {
  const cause = toError(error)
  const message = cause.message.toLowerCase()
  let code: FileErrorCode = 'unknown'
  if (cause.name === 'AbortError') code = 'aborted'
  else if (cause.name === 'FileNotFoundError' || cause.name === 'NotFoundError') code = 'not_found'
  else if (cause.name === 'InvalidArgumentError') code = 'invalid'
  else if (message.includes('permission denied')) code = 'permission_denied'
  else if (message.includes('not a directory')) code = 'not_directory'
  else if (message.includes('is a directory')) code = 'is_directory'
  else if (message.includes('no such file')) code = 'not_found'
  return new FileError(code, cause.message, filePath, cause)
}

function toFileInfo(entry: CloudEntry, addressedPath: string): FileInfo {
  return {
    name: posix.basename(addressedPath) || '/',
    path: addressedPath,
    kind: entry.symlinkTarget || entry.type === 'symlink' ? 'symlink' : entry.type === 'dir' ? 'directory' : 'file',
    size: entry.size,
    mtimeMs: entry.modifiedTime?.getTime() ?? 0
  }
}

export class CloudExecutionEnv implements ExecutionEnv {
  cwd: string
  private readonly activeProcesses = new Set<{ terminateAsAborted(): void; done: Promise<void> }>()
  private closed = false

  constructor(
    private readonly machine: CloudMachine,
    private readonly policy: OpenPipalExecutionPolicy,
    cwd: string = machine.home
  ) {
    this.cwd = cwd
  }

  private resolve(requestedPath: string): string {
    let normalized = requestedPath
    if (normalized === '~') normalized = this.machine.home
    else if (normalized.startsWith('~/')) normalized = posix.join(this.machine.home, normalized.slice(2))
    else if (normalized.startsWith('file://')) {
      try { normalized = decodeURIComponent(new URL(normalized).pathname) } catch { /* 留原样，后面按相对路径处理 */ }
    }
    return posix.isAbsolute(normalized) ? posix.normalize(normalized) : posix.join(this.cwd, normalized)
  }

  private async file<T>(requestedPath: string, operation: (absolute: string) => Promise<T>, signal?: AbortSignal): Promise<Result<T, FileError>> {
    const absolute = this.resolve(requestedPath)
    if (signal?.aborted) return { ok: false, error: new FileError('aborted', 'aborted', absolute) }
    try {
      return { ok: true, value: await operation(absolute) }
    } catch (error) {
      if (signal?.aborted) return { ok: false, error: new FileError('aborted', 'aborted', absolute) }
      return { ok: false, error: toFileError(error, absolute) }
    }
  }

  /** 用云端的 coreutils 办 Pi 接口里服务商 API 没有直接对应的事；非零退出把 stderr 翻成文件错误。 */
  private async helper(command: string, addressedPath: string, signal?: AbortSignal): Promise<Result<string, FileError>> {
    const result = await this.exec(command, { timeout: HELPER_TIMEOUT_SECONDS, abortSignal: signal })
    if (!result.ok) {
      const code: FileErrorCode = result.error.code === 'aborted' ? 'aborted' : 'unknown'
      return { ok: false, error: new FileError(code, result.error.message, addressedPath, result.error) }
    }
    if (result.value.exitCode !== 0) {
      return { ok: false, error: toFileError(new Error(result.value.stderr.trim() || `exit ${result.value.exitCode}`), addressedPath) }
    }
    return { ok: true, value: result.value.stdout }
  }

  async absolutePath(requestedPath: string): Promise<Result<string, FileError>> {
    return { ok: true, value: this.resolve(requestedPath) }
  }

  async joinPath(parts: string[]): Promise<Result<string, FileError>> {
    return { ok: true, value: posix.join(...parts) }
  }

  readTextFile(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    return this.file(requestedPath, absolute => this.machine.readText(absolute, abortSignal), abortSignal)
  }

  async readTextLines(
    requestedPath: string,
    options: { maxLines?: number; abortSignal?: AbortSignal } = {}
  ): Promise<Result<string[], FileError>> {
    const text = await this.readTextFile(requestedPath, options.abortSignal)
    if (!text.ok) return text
    const lines = text.value.split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return { ok: true, value: options.maxLines === undefined ? lines : lines.slice(0, options.maxLines) }
  }

  readBinaryFile(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<Uint8Array, FileError>> {
    return this.file(requestedPath, absolute => this.machine.readBytes(absolute, abortSignal), abortSignal)
  }

  writeFile(requestedPath: string, content: string | Uint8Array, abortSignal?: AbortSignal): Promise<Result<void, FileError>> {
    return this.file(requestedPath, absolute => this.machine.write(absolute, content, abortSignal), abortSignal)
  }

  async appendFile(requestedPath: string, content: string | Uint8Array, abortSignal?: AbortSignal): Promise<Result<void, FileError>> {
    // 服务商没有追加写。bash 工具输出很长时会一块一块往临时文件里追加，读出来拼上再整份写回
    // 会随文件变大越来越慢，所以在云端用 `base64 -d >>` 追加，每块一次往返。
    const absolute = this.resolve(requestedPath)
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
    const target = shellQuote(absolute)
    const makeParent = `mkdir -p -- ${shellQuote(posix.dirname(absolute))}`
    if (bytes.byteLength === 0) {
      const result = await this.helper(`${makeParent} && touch -- ${target}`, absolute, abortSignal)
      return result.ok ? { ok: true, value: undefined } : result
    }
    for (let offset = 0; offset < bytes.byteLength; offset += APPEND_PIECE_BYTES) {
      const piece = bytes.subarray(offset, offset + APPEND_PIECE_BYTES).toString('base64')
      const result = await this.helper(`${makeParent} && printf %s '${piece}' | base64 -d >> ${target}`, absolute, abortSignal)
      if (!result.ok) return result
    }
    return { ok: true, value: undefined }
  }

  async renameFile(sourcePath: string, destinationPath: string, abortSignal?: AbortSignal): Promise<Result<void, FileError>> {
    const destination = this.resolve(destinationPath)
    return this.file(sourcePath, source => this.machine.rename(source, destination, abortSignal), abortSignal)
  }

  fileInfo(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<FileInfo, FileError>> {
    return this.file(requestedPath, async absolute => toFileInfo(await this.machine.info(absolute, abortSignal), absolute), abortSignal)
  }

  listDir(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<FileInfo[], FileError>> {
    return this.file(requestedPath, async absolute => {
      const entries = await this.machine.list(absolute, abortSignal)
      return entries.map(entry => toFileInfo(entry, posix.join(absolute, entry.name)))
    }, abortSignal)
  }

  async canonicalPath(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    const absolute = this.resolve(requestedPath)
    const result = await this.helper(`realpath -e -- ${shellQuote(absolute)}`, absolute, abortSignal)
    return result.ok ? { ok: true, value: result.value.trim() } : result
  }

  exists(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<boolean, FileError>> {
    return this.file(requestedPath, absolute => this.machine.exists(absolute, abortSignal), abortSignal)
  }

  async createDir(
    requestedPath: string,
    options: { recursive?: boolean; abortSignal?: AbortSignal } = {}
  ): Promise<Result<void, FileError>> {
    if (options.recursive === false) {
      const absolute = this.resolve(requestedPath)
      const result = await this.helper(`mkdir -- ${shellQuote(absolute)}`, absolute, options.abortSignal)
      return result.ok ? { ok: true, value: undefined } : result
    }
    return this.file(requestedPath, absolute => this.machine.makeDir(absolute, options.abortSignal), options.abortSignal)
  }

  async remove(
    requestedPath: string,
    options: { recursive?: boolean; force?: boolean; abortSignal?: AbortSignal } = {}
  ): Promise<Result<void, FileError>> {
    const absolute = this.resolve(requestedPath)
    const flags = `${options.recursive ? ' -r' : ''}${options.force ? ' -f' : ''}`
    const result = await this.helper(`rm${flags} -- ${shellQuote(absolute)}`, absolute, options.abortSignal)
    return result.ok ? { ok: true, value: undefined } : result
  }

  /**
   * 临时文件不放 /tmp：2026-09-28 真机上，命令在 /tmp 里建好的临时文件，服务商的文件接口再往里写
   * 会报 permission denied（execute_code 先建临时文件再写代码，在云上全挂）。/tmp 是所有人可写、
   * 带粘滞位的目录，Linux 对这种目录里「别人的文件」开写有额外限制（推断是这条，没单独证实）；
   * 放在家目录下自己的目录里就没有这层限制，命令和文件接口两边都能读写。
   */
  private tempRoot(): string {
    return posix.join(this.machine.home, '.cache', 'openpipal-tmp')
  }

  async createTempDir(prefix = 'tmp-', abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    const root = this.tempRoot()
    const template = `${root}/${prefix}XXXXXX`
    const result = await this.helper(`mkdir -p -- ${shellQuote(root)} && mktemp -d -- ${shellQuote(template)}`, template, abortSignal)
    return result.ok ? { ok: true, value: result.value.trim() } : result
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string; abortSignal?: AbortSignal } = {}
  ): Promise<Result<string, FileError>> {
    const root = this.tempRoot()
    const template = `${root}/${options.prefix ?? ''}XXXXXX`
    const suffix = options.suffix ? ` --suffix=${shellQuote(options.suffix)}` : ''
    const result = await this.helper(`mkdir -p -- ${shellQuote(root)} && mktemp${suffix} -- ${shellQuote(template)}`, template, options.abortSignal)
    return result.ok ? { ok: true, value: result.value.trim() } : result
  }

  async exec(command: string, options: ShellExecOptions = {}): Promise<Result<ExecValue, ExecutionError>> {
    if (this.closed || options.abortSignal?.aborted) return aborted()
    const timeoutSeconds = options.timeout ?? this.policy.defaultTimeoutSeconds
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      return { ok: false, error: new ExecutionError('timeout', 'Invalid timeout: must be a finite positive number of seconds') }
    }
    if (timeoutSeconds > this.policy.maxTimeoutSeconds) {
      return { ok: false, error: new ExecutionError('timeout', `Invalid timeout: OpenPipal allows at most ${this.policy.maxTimeoutSeconds} seconds`) }
    }

    const stdout = new OpenPipalBoundedOutputCapture('stdout', this.policy.maxCaptureBytesPerStream)
    const stderr = new OpenPipalBoundedOutputCapture('stderr', this.policy.maxCaptureBytesPerStream)
    let totalOutputBytes = 0
    let outputLimitObservedBytes: number | undefined
    let terminationReason: TerminationReason | undefined
    let callbackError: Error | undefined
    let running: CloudProcess | undefined
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })

    const terminate = (reason: TerminationReason, error?: Error): void => {
      if (!terminationReason) {
        terminationReason = reason
        callbackError = error
      }
      void running?.kill().catch(() => undefined)
    }
    const onAbort = (): void => terminate('aborted')
    const active = { terminateAsAborted: onAbort, done }
    const handleOutput = (
      capture: OpenPipalBoundedOutputCapture,
      callback: ((chunk: string) => void) | undefined,
      chunk: string
    ): void => {
      if (terminationReason) return
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      const remainingBytes = this.policy.maxTotalOutputBytes - totalOutputBytes
      const exceedsLimit = chunkBytes > remainingBytes
      const accepted = exceedsLimit ? utf8Prefix(chunk, remainingBytes) : chunk
      const acceptedBytes = Buffer.byteLength(accepted, 'utf8')
      if (acceptedBytes > 0) {
        capture.append(accepted)
        totalOutputBytes += acceptedBytes
      }
      try {
        if (accepted) callback?.(accepted)
      } catch (error) {
        terminate('callback_error', toError(error))
        return
      }
      if (exceedsLimit) {
        outputLimitObservedBytes = totalOutputBytes + (chunkBytes - acceptedBytes)
        terminate('output_limit')
      }
    }

    this.activeProcesses.add(active)
    options.abortSignal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => terminate('timeout'), timeoutSeconds * 1000)
    let exitCode = 0
    let failure: Error | undefined
    try {
      running = await this.machine.start(command, {
        cwd: options.cwd ? this.resolve(options.cwd) : this.cwd,
        env: options.env,
        timeoutMs: timeoutSeconds * 1000 + PROVIDER_TIMEOUT_GRACE_MS,
        onStdout: chunk => handleOutput(stdout, options.onStdout, chunk),
        onStderr: chunk => handleOutput(stderr, options.onStderr, chunk)
      })
      // 开进程的路上就被取消 / 超时的，进程到手再补一刀
      if (terminationReason) void running.kill().catch(() => undefined)
      exitCode = (await running.wait()).exitCode
    } catch (error) {
      failure = toError(error)
    } finally {
      clearTimeout(timer)
      options.abortSignal?.removeEventListener('abort', onAbort)
      this.activeProcesses.delete(active)
      resolveDone()
    }

    if (terminationReason === 'callback_error') {
      const cause = callbackError ?? new Error('Shell output callback failed')
      return { ok: false, error: new ExecutionError('callback_error', cause.message, cause) }
    }
    if (terminationReason === 'timeout') {
      return { ok: false, error: new ExecutionError('timeout', `timeout:${timeoutSeconds}`) }
    }
    if (terminationReason === 'output_limit') {
      return {
        ok: false,
        error: new ExecutionError(
          'unknown',
          `Command output exceeded OpenPipal's stdout + stderr limit of ${this.policy.maxTotalOutputBytes} bytes (observed at least ${outputLimitObservedBytes ?? this.policy.maxTotalOutputBytes + 1} bytes); process terminated`
        )
      }
    }
    if (terminationReason === 'aborted' || options.abortSignal?.aborted) return aborted()
    if (failure) {
      return { ok: false, error: new ExecutionError('spawn_error', `Cloud computer command failed: ${failure.message}`, failure) }
    }
    return { ok: true, value: { stdout: stdout.value(), stderr: stderr.value(), exitCode } }
  }

  /** 只结束这个环境里还在跑的命令；云电脑本身的开关机归调用方管。 */
  async cleanup(): Promise<void> {
    this.closed = true
    const pending = Array.from(this.activeProcesses)
    for (const execution of pending) execution.terminateAsAborted()
    if (pending.length === 0) return
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.allSettled(pending.map(execution => execution.done)),
      new Promise<void>((resolve) => { timeoutId = setTimeout(resolve, 1_000) })
    ])
    if (timeoutId) clearTimeout(timeoutId)
  }
}

// ─── 云电脑模式：干活在云上，App 自己的文件留在本机 ───────────────────────────────

/**
 * 这个路径该在哪台电脑上：绝对路径、且落在 localRoots（App 自己的文件：记忆、技能、附件、产出）下 → 本机；
 * 其余（相对路径、~ 开头、云上的绝对路径）→ 云电脑。macOS / Windows 的文件系统不分大小写，比较前先折叠。
 */
export function staysOnThisComputer(requestedPath: string, localRoots: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  if (!requestedPath || requestedPath.startsWith('~')) return false
  let candidate = requestedPath
  if (candidate.startsWith('file://')) {
    try { candidate = decodeURIComponent(new URL(candidate).pathname) } catch { return false }
  }
  const native = platform === 'win32' ? path.win32 : path.posix
  if (!native.isAbsolute(candidate)) return false
  const fold = (value: string): string => (platform === 'darwin' || platform === 'win32' ? value.toLowerCase() : value)
  const target = fold(native.resolve(candidate))
  return localRoots.some(root => {
    const relative = native.relative(fold(native.resolve(root)), target)
    return relative === '' || (!relative.startsWith('..') && !native.isAbsolute(relative))
  })
}

/**
 * bash 输出太长时，完整输出存在本机临时目录的 `pi-bash-<id>.log`（文件工具在本机跑截断）。
 * 结果里给 AI 的就是这个本机路径，所以云电脑模式下它得留在本机这一半，AI 才读得到。
 */
export function isHostToolOutputFile(requestedPath: string, tmpDir: string = os.tmpdir()): boolean {
  return path.dirname(requestedPath) === tmpDir && /^pi-bash-[0-9a-f]+\.log$/.test(path.basename(requestedPath))
}

/**
 * Pi 的文件工具按本机的路径规则解析路径。Windows 上一个云上路径 `/home/user/a.txt` 会被解析成
 * `C:\home\user\a.txt`——落到云电脑那一半之前换回 POSIX 形式。别的平台原样不动。
 */
export function toCloudPath(requestedPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || !/^[A-Za-z]:\\/.test(requestedPath)) return requestedPath
  return requestedPath.slice(2).replace(/\\/g, '/')
}

/**
 * 云电脑模式下 AI 手里的执行环境。命令一律在云电脑上跑；文件按路径分：App 自己的文件（localRoots 下）
 * 照旧在本机读写——记忆、技能这些是 App 的，不该跟着一台随时可能被删的云电脑走——其余都在云电脑上。
 */
/** 云电脑那一半：通用执行环境，外加 execute_code 要的临时文件 */
export type CloudSideEnv = ExecutionEnv & Pick<CloudExecutionEnv, 'createTempFile'>

export class CloudModeExecutionEnv implements ExecutionEnv {
  constructor(
    readonly cloud: CloudSideEnv,
    readonly local: ExecutionEnv,
    readonly localRoots: readonly string[],
    private readonly platform: NodeJS.Platform = process.platform
  ) {}

  get cwd(): string {
    return this.cloud.cwd
  }

  staysLocal(requestedPath: string): boolean {
    return staysOnThisComputer(requestedPath, this.localRoots, this.platform) || isHostToolOutputFile(requestedPath)
  }

  /** 本机那一半拿原路径；云电脑那一半拿 POSIX 路径（见 toCloudPath） */
  private on<T>(requestedPath: string, run: (env: ExecutionEnv, target: string) => T): T {
    return this.staysLocal(requestedPath)
      ? run(this.local, requestedPath)
      : run(this.cloud, toCloudPath(requestedPath, this.platform))
  }

  absolutePath(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    return this.on(requestedPath, (env, target) => env.absolutePath(target, abortSignal))
  }

  readTextFile(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    return this.on(requestedPath, (env, target) => env.readTextFile(target, abortSignal))
  }

  readBinaryFile(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<Uint8Array, FileError>> {
    return this.on(requestedPath, (env, target) => env.readBinaryFile(target, abortSignal))
  }

  writeFile(requestedPath: string, content: string | Uint8Array, abortSignal?: AbortSignal): Promise<Result<void, FileError>> {
    return this.on(requestedPath, (env, target) => env.writeFile(target, content, abortSignal))
  }

  fileInfo(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<FileInfo, FileError>> {
    return this.on(requestedPath, (env, target) => env.fileInfo(target, abortSignal))
  }

  canonicalPath(requestedPath: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
    return this.on(requestedPath, (env, target) => env.canonicalPath(target, abortSignal))
  }

  createDir(requestedPath: string, options?: { recursive?: boolean; abortSignal?: AbortSignal }): Promise<Result<void, FileError>> {
    return this.on(requestedPath, (env, target) => env.createDir(target, options))
  }

  remove(requestedPath: string, options?: { recursive?: boolean; force?: boolean; abortSignal?: AbortSignal }): Promise<Result<void, FileError>> {
    return this.on(requestedPath, (env, target) => env.remove(target, options))
  }

  createTempFile(options?: { prefix?: string; suffix?: string; abortSignal?: AbortSignal }): Promise<Result<string, FileError>> {
    return this.cloud.createTempFile(options)
  }

  exec(command: string, options?: ShellExecOptions): Promise<Result<ExecValue, ExecutionError>> {
    return this.cloud.exec(command, options)
  }

  async cleanup(): Promise<void> {
    await Promise.all([this.cloud.cleanup(), this.local.cleanup()])
  }
}

// ─── E2B 适配 ────────────────────────────────────────────────────────────────

/** E2B 桌面沙箱的默认用户家目录（desktop 模板以 user 身份运行） */
export const E2B_HOME = '/home/user'

/**
 * 命令和文件读写一律写明同一个用户，不靠服务商各自的默认身份：bash 建的文件 edit 要改得动，
 * 反过来也一样（2026-09-28 真机验过：whoami 是 user，bash 建的文件 edit 改成功）。桌面模板的家目录就是这个用户的。
 */
const E2B_USER = 'user'

function fromE2BEntry(entry: {
  name: string
  path: string
  type?: string
  size: number
  modifiedTime?: Date
  symlinkTarget?: string
}): CloudEntry {
  return {
    name: entry.name,
    path: entry.path,
    type: entry.type === 'dir' ? 'dir' : entry.type === 'symlink' ? 'symlink' : 'file',
    size: entry.size,
    modifiedTime: entry.modifiedTime,
    symlinkTarget: entry.symlinkTarget
  }
}

export function e2bMachine(sandbox: E2BDesktopSandbox): CloudMachine {
  return {
    home: E2B_HOME,
    readText: (filePath, signal) => sandbox.files.read(filePath, { format: 'text', user: E2B_USER, signal }),
    readBytes: (filePath, signal) => sandbox.files.read(filePath, { format: 'bytes', user: E2B_USER, signal }),
    async write(filePath, data, signal) {
      // Uint8Array 可能是更大 buffer 的一段视图，拷一份得到恰好等长的 ArrayBuffer
      await sandbox.files.write(filePath, typeof data === 'string' ? data : data.slice().buffer, { user: E2B_USER, signal })
    },
    list: async (dirPath, signal) => (await sandbox.files.list(dirPath, { depth: 1, user: E2B_USER, signal })).map(fromE2BEntry),
    info: async (filePath, signal) => fromE2BEntry(await sandbox.files.getInfo(filePath, { user: E2B_USER, signal })),
    exists: (filePath, signal) => sandbox.files.exists(filePath, { user: E2B_USER, signal }),
    async makeDir(dirPath, signal) {
      await sandbox.files.makeDir(dirPath, { user: E2B_USER, signal })
    },
    async rename(from, to, signal) {
      await sandbox.files.rename(from, to, { user: E2B_USER, signal })
    },
    async start(command, options) {
      const handle = await sandbox.commands.run(command, {
        background: true,
        user: E2B_USER,
        cwd: options.cwd,
        envs: options.env,
        timeoutMs: options.timeoutMs,
        onStdout: options.onStdout,
        onStderr: options.onStderr
      })
      return {
        async wait() {
          try {
            return { exitCode: (await handle.wait()).exitCode }
          } catch (error) {
            // 非零退出在 E2B 里是抛 CommandExitError；执行环境要的是退出码，不是异常
            if (error instanceof Error && error.name === 'CommandExitError') {
              return { exitCode: (error as Error & { exitCode: number }).exitCode }
            }
            throw error
          }
        },
        async kill() {
          await handle.kill()
        }
      }
    }
  }
}
