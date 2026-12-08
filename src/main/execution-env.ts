/**
 * OpenPipal's execution-environment contract: where the AI's files and
 * commands actually live (this computer, a cloud computer, or a split of the
 * two). Tools talk to an ExecutionEnv instead of `fs` / `child_process`, so the
 * same read / write / edit / bash / grep work locally and in the cloud.
 *
 * Only the members OpenPipal calls are here. Fallible operations return a
 * Result instead of throwing, so callers decide what an error means to the
 * model; `getOrThrow` is the bridge for tool code that should throw.
 */
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core'
import type { Static, TSchema } from 'typebox'

export type Result<T, E = Error> = { ok: true; value: T } | { ok: false; error: E }

export function ok<T, E = never>(value: T): Result<T, E> {
  return { ok: true, value }
}

export function err<T = never, E = Error>(error: E): Result<T, E> {
  return { ok: false, error }
}

export function getOrThrow<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw result.error
  return result.value
}

export type FileErrorCode =
  | 'aborted'
  | 'not_found'
  | 'permission_denied'
  | 'not_directory'
  | 'is_directory'
  | 'invalid'
  | 'not_supported'
  | 'unknown'

export class FileError extends Error {
  constructor(
    readonly code: FileErrorCode,
    message: string,
    readonly path?: string,
    cause?: unknown
  ) {
    super(message)
    this.name = 'FileError'
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}

export type ExecutionErrorCode =
  | 'aborted'
  | 'timeout'
  | 'shell_unavailable'
  | 'spawn_error'
  | 'callback_error'
  | 'unknown'

export class ExecutionError extends Error {
  constructor(
    readonly code: ExecutionErrorCode,
    message: string,
    cause?: unknown
  ) {
    super(message)
    this.name = 'ExecutionError'
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
  }
}

export interface FileInfo {
  name: string
  path: string
  kind: 'file' | 'directory' | 'symlink'
  size: number
  mtimeMs: number
}

export interface ShellExecOptions {
  /** Relative paths resolve against the environment's cwd. */
  cwd?: string
  env?: Record<string, string>
  /** false = the child sees only `env`; default inherits the environment's own safe variables. */
  inheritEnv?: boolean
  /** Seconds; the environment applies its own default and maximum. */
  timeout?: number
  abortSignal?: AbortSignal
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
}

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface ExecutionEnv {
  /** Relative paths resolve against this directory. */
  readonly cwd: string
  /** Expands `~` and `file://` with this environment's rules; never touches the file system. */
  absolutePath(path: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>>
  /** Symlinks resolved; fails with not_found for a missing path. */
  canonicalPath(path: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>>
  /** Does not follow a symlink at the path itself. */
  fileInfo(path: string, abortSignal?: AbortSignal): Promise<Result<FileInfo, FileError>>
  readTextFile(path: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>>
  readBinaryFile(path: string, abortSignal?: AbortSignal): Promise<Result<Uint8Array, FileError>>
  /** Creates missing parent directories. */
  writeFile(path: string, content: string | Uint8Array, abortSignal?: AbortSignal): Promise<Result<void, FileError>>
  createDir(path: string, options?: { recursive?: boolean; abortSignal?: AbortSignal }): Promise<Result<void, FileError>>
  remove(path: string, options?: { recursive?: boolean; force?: boolean; abortSignal?: AbortSignal }): Promise<Result<void, FileError>>
  /** A non-zero exit is a successful Result; timeouts, aborts and spawn failures are ExecutionErrors. */
  exec(command: string, options?: ShellExecOptions): Promise<Result<ExecResult, ExecutionError>>
  /** Ends this environment's running commands. */
  cleanup(): Promise<void>
}

/** What execution tools receive per call. */
export interface ExecutionToolContext {
  env: ExecutionEnv
}

/** An AgentTool whose execute also receives the turn's execution context. */
export type ContextTool<
  TContext extends object | undefined,
  TParameters extends TSchema = TSchema,
  TDetails = unknown
> = Omit<AgentTool<TParameters, TDetails>, 'execute'> & {
  execute(
    toolCallId: string,
    params: Static<TParameters>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    context: TContext
  ): Promise<AgentToolResult<TDetails>>
}
