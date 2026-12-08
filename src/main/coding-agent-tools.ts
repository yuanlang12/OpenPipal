/**
 * read / write / edit / bash come from Pi's coding agent (Pi 1.0 removed the
 * execution tools from pi-agent-core). This is the only module in the runtime
 * that imports them, and it binds each one to an OpenPipal ExecutionEnv so the
 * same tool works on this computer, on a cloud computer, or split between the
 * two.
 *
 * What the coding-agent tools would otherwise do on their own, and is kept
 * OpenPipal's here:
 * - file and process I/O goes through the ExecutionEnv (pluggable operations);
 * - read: images are decided from the bytes and processed by OpenPipal's own
 *   processor; the coding agent's processor never runs;
 * - read paths: unicode-space / `@` normalisation, `~` and the macOS
 *   screenshot-name variants are resolved by the environment;
 * - bash: the child sees only the environment's sanitized variables, never the
 *   coding agent's copy of process.env; control characters are stripped from
 *   output before truncation, as before.
 */
import nodePath from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { createBashTool, type BashOperations } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js'
import { createEditTool, type EditOperations } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit.js'
import { createReadTool, type ReadOperations } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js'
import { createWriteTool, type WriteOperations } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/write.js'
// The same truncation rules the file tools use, for OpenPipal's grep / find / ls.
export {
  DEFAULT_MAX_BYTES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  truncateHead,
  type TruncationResult
} from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/truncate.js'
import { getOrThrow, type ExecutionEnv } from './execution-env'
import { detectReadImageMimeType, type ReadImageProcessor } from './agent-runtime/pi-core-read-image'

export type BashTool = ReturnType<typeof createBashTool>

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g

/** What models commonly put around a path: non-breaking spaces, a leading `@`. */
function normalizeToolPath(requested: string): string {
  const normalized = requested.replace(UNICODE_SPACES, ' ')
  return normalized.startsWith('@') ? normalized.slice(1) : normalized
}

/**
 * macOS names screenshots with a narrow no-break space before AM/PM, in NFD, and
 * with a curly apostrophe; a model types none of those. First existing variant wins.
 */
async function resolveReadPath(env: ExecutionEnv, requested: string, signal?: AbortSignal): Promise<string> {
  const resolved = getOrThrow(await env.absolutePath(normalizeToolPath(requested), signal))
  const variants = Array.from(new Set([
    resolved,
    resolved.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    resolved.normalize('NFD'),
    resolved.replace(/'/g, '\u2019'),
    resolved.normalize('NFD').replace(/'/g, '\u2019')
  ]))
  for (const variant of variants) {
    const info = await env.fileInfo(variant, signal)
    if (info.ok) return variant
    if (info.error.code !== 'not_found') throw info.error
  }
  return resolved
}

async function readImageResult(
  bytes: Uint8Array,
  mimeType: string,
  processImage: ReadImageProcessor
): Promise<AgentToolResult<undefined>> {
  const processed = await processImage(bytes, mimeType, { autoResizeImages: true })
  if (!processed.ok) {
    return { content: [{ type: 'text', text: `Read image file [${mimeType}]\n${processed.message}` }], details: undefined }
  }
  const hints = processed.hints.length > 0 ? `\n${processed.hints.join('\n')}` : ''
  return {
    content: [
      { type: 'text', text: `Read image file [${processed.mimeType}]${hints}` },
      { type: 'image', data: processed.data, mimeType: processed.mimeType }
    ],
    details: undefined
  }
}

export interface EnvToolOptions {
  /**
   * The environment is not this computer (cloud computers): `~` and `file://`
   * mean its home, not ours. The coding-agent tools expand them with this
   * computer's rules, so they get the environment's absolute path instead.
   *
   * The same goes for the path they hand to the operations: joined onto cwd
   * with this computer's rules, so on Windows a cloud computer's
   * /home/user/a.py comes back as C:\home\user\a.py. Each call therefore
   * resolves its file in the environment itself and its operations use that.
   */
  expandHomeInEnv?: boolean
}

function homeRelative(requested: string): boolean {
  const normalized = normalizeToolPath(requested)
  return normalized.startsWith('~') || normalized.startsWith('file://')
}

async function pathForTool(env: ExecutionEnv, requested: string, options: EnvToolOptions, signal?: AbortSignal): Promise<string> {
  return options.expandHomeInEnv && homeRelative(requested)
    ? getOrThrow(await env.absolutePath(normalizeToolPath(requested), signal))
    : requested
}

/** The folder of a path in the environment's own form (a cloud computer's is POSIX whatever this computer is). */
function envDirname(envPath: string): string {
  return (envPath.startsWith('/') ? nodePath.posix : nodePath).dirname(envPath)
}

export function createEnvReadTool(
  env: ExecutionEnv,
  processImage: ReadImageProcessor,
  options: EnvToolOptions = {}
): ReturnType<typeof createReadTool> {
  // The wrapper already read the file to look for an image; hand those bytes to
  // the text path instead of reading twice (a cache miss just reads again).
  const prefetched = new Map<string, Uint8Array>()
  // Text only reaches here. A UTF-8 byte-order mark is not content the model should see.
  const textBytes = (bytes: Uint8Array): Buffer => {
    const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
    return Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start)
  }
  const operations: ReadOperations = {
    readFile: async (absolutePath) =>
      textBytes(prefetched.get(absolutePath) ?? getOrThrow(await env.readBinaryFile(absolutePath))),
    // Reading the bytes is the access check: its error is the one the model sees.
    access: async () => undefined,
    // Images never reach the coding agent's read (handled above it).
    detectImageMimeType: async () => undefined
  }
  const read = createReadTool(env.cwd, { operations })
  return {
    ...read,
    async execute(toolCallId, params, signal, onUpdate) {
      const absolutePath = await resolveReadPath(env, params.path, signal)
      const bytes = getOrThrow(await env.readBinaryFile(absolutePath, signal))
      const mimeType = detectReadImageMimeType(bytes)
      if (mimeType) return readImageResult(bytes, mimeType, processImage)
      if (options.expandHomeInEnv) {
        // In another environment hand over the path already resolved there, and
        // this call's bytes whatever path comes back (see EnvToolOptions).
        const here = createReadTool(env.cwd, { operations: { ...operations, readFile: async () => textBytes(bytes) } })
        return here.execute(toolCallId, { ...params, path: absolutePath }, signal, onUpdate)
      }
      prefetched.set(absolutePath, bytes)
      try {
        return await read.execute(toolCallId, params, signal, onUpdate)
      } finally {
        prefetched.delete(absolutePath)
      }
    }
  }
}

export function createEnvWriteTool(env: ExecutionEnv, options: EnvToolOptions = {}): ReturnType<typeof createWriteTool> {
  const operations: WriteOperations = {
    mkdir: async (dir) => getOrThrow(await env.createDir(dir, { recursive: true })),
    writeFile: async (absolutePath, content) => getOrThrow(await env.writeFile(absolutePath, content))
  }
  const write = createWriteTool(env.cwd, { operations })
  return {
    ...write,
    async execute(toolCallId, params, signal, onUpdate) {
      const path = await pathForTool(env, params.path, options, signal)
      if (!options.expandHomeInEnv) return write.execute(toolCallId, { ...params, path }, signal, onUpdate)
      const file = getOrThrow(await env.absolutePath(normalizeToolPath(path), signal))
      const here = createWriteTool(env.cwd, {
        operations: {
          mkdir: () => operations.mkdir(envDirname(file)),
          writeFile: (_seen, content) => operations.writeFile(file, content)
        }
      })
      return here.execute(toolCallId, { ...params, path }, signal, onUpdate)
    }
  }
}

export function createEnvEditTool(env: ExecutionEnv, options: EnvToolOptions = {}): ReturnType<typeof createEditTool> {
  const operations: EditOperations = {
    // A thrown FileError carries the environment's code, so the model reads
    // "Could not edit file: x. Error code: not_found." as before.
    access: async (absolutePath) => {
      const info = getOrThrow(await env.fileInfo(absolutePath))
      if (info.kind === 'directory') throw new Error('Path is not a file')
    },
    readFile: async (absolutePath) => {
      const bytes = getOrThrow(await env.readBinaryFile(absolutePath))
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    },
    writeFile: async (absolutePath, content) => getOrThrow(await env.writeFile(absolutePath, content))
  }
  const edit = createEditTool(env.cwd, { operations })
  return {
    ...edit,
    async execute(toolCallId, params, signal, onUpdate) {
      const path = typeof params?.path === 'string' ? await pathForTool(env, params.path, options, signal) : params?.path
      if (!options.expandHomeInEnv || typeof path !== 'string') return edit.execute(toolCallId, { ...params, path }, signal, onUpdate)
      const file = getOrThrow(await env.absolutePath(normalizeToolPath(path), signal))
      const here = createEditTool(env.cwd, {
        operations: {
          access: () => operations.access(file),
          readFile: () => operations.readFile(file),
          writeFile: (_seen, content) => operations.writeFile(file, content)
        }
      })
      return here.execute(toolCallId, { ...params, path }, signal, onUpdate)
    }
  }
}

/**
 * Control characters other than tab / newline (carriage returns included) never reach the model.
 * Colour codes go whole, via Node's own stripper: dropping only their ESC left `[31m` in the text.
 */
function withoutShellNoise(chunk: string): string {
  let clean = ''
  for (const character of stripVTControlCharacters(chunk)) {
    const code = character.charCodeAt(0)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0xfff9 && code <= 0xfffb)) continue
    clean += character
  }
  return clean
}

function shellOperations(env: ExecutionEnv): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout }) {
      const forward = (chunk: string): void => {
        const clean = withoutShellNoise(chunk)
        if (clean) onData(Buffer.from(clean, 'utf8'))
      }
      const result = await env.exec(command, { cwd, timeout, abortSignal: signal, onStdout: forward, onStderr: forward })
      if (result.ok) return { exitCode: result.value.exitCode }
      // The coding agent words these two itself ("Command aborted", "Command timed out after N seconds").
      if (result.error.code === 'aborted') throw new Error('aborted')
      if (result.error.code === 'timeout' && result.error.message.startsWith('timeout:')) throw new Error(result.error.message)
      throw result.error
    }
  }
}

/** A shell tool whose commands run in `env` (PowerShell environments included). */
export function createEnvShellTool(env: ExecutionEnv): BashTool {
  return createBashTool(env.cwd, { operations: shellOperations(env), exposeSessionEnvironment: false })
}

