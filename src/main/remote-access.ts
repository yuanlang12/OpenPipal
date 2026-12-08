/**
 * 远程访问：App 跑在云电脑上时，主人从自己的浏览器 / 手机经公开地址进来用（设计稿 §12 第 3 段第 2 步）。
 *
 * 开关是一个文件（`credential-paths.ts getRemoteAccessPath()`）：没有这个文件，App 不开对外端口，代码路径走不到。
 * 文件里只有端口和口令的加盐散列，口令本身不落盘；谁装机谁生成口令、写散列、把口令交给主人。
 *
 * 进门：`POST /remote/login` 交口令 → 换一把会话令牌，之后每个请求带在 `x-openpipal-remote-token` 头里。
 * 不用 cookie：浏览器不会自动替别的网站带上它，省掉跨站伪造那一整类问题。
 * 连错几次就要等，越错等得越久（公开地址后面看不到真实来源，只能按整个进程算）。
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import type { IncomingHttpHeaders } from 'http'
import { promisify } from 'util'
import { getRemoteAccessPath } from './credential-paths'

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>

export const REMOTE_AUTH_HEADER = 'x-openpipal-remote-token'

export interface RemoteAccessConfig {
  /** 对外端口（听所有网卡；本机那个 :3031 照旧只听本机） */
  port: number
  salt: string
  hash: string
  /** 可选：只认这个 Host（如 `3032-<机器 id>.e2b.app`）。不写就不查——令牌在请求头里，换个 Host 也绕不过去 */
  host?: string
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
/** Crockford base32：去掉了容易看错的 I L O U */
const PASSCODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 去掉空格和连字符、转大写，O 当 0、I / L 当 1——手机上照着念也不容易输错 */
export function normalizePasscode(input: string): string {
  return input.replace(/[\s-]+/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
}

/** 16 位、80 比特，四个一组：`7K2M-QX9D-4TRB-HN3W` */
export function generatePasscode(): string {
  const bytes = randomBytes(16)
  const chars = Array.from(bytes, byte => PASSCODE_ALPHABET[byte % 32])
  return [0, 4, 8, 12].map(start => chars.slice(start, start + 4).join('')).join('-')
}

export async function hashPasscode(passcode: string, salt: Buffer = randomBytes(16)): Promise<{ salt: string; hash: string }> {
  const derived = await scrypt(normalizePasscode(passcode), salt, 32)
  return { salt: salt.toString('base64'), hash: derived.toString('base64') }
}

export function readRemoteAccessConfig(path: string = getRemoteAccessPath()): RemoteAccessConfig | null {
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RemoteAccessConfig>
    const port = Number(value.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
    if (typeof value.salt !== 'string' || typeof value.hash !== 'string' || !value.salt || !value.hash) return null
    return { port, salt: value.salt, hash: value.hash, ...(typeof value.host === 'string' && value.host ? { host: value.host.toLowerCase() } : {}) }
  } catch {
    return null
  }
}

/** 文件内容（装机的一方在别的机器上算好、再写过去时用） */
export async function buildRemoteAccessFile(passcode: string, port: number, host?: string): Promise<string> {
  const { salt, hash } = await hashPasscode(passcode)
  return JSON.stringify({ port, salt, hash, ...(host ? { host } : {}) }, null, 2)
}

export type RemoteLoginResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; status: 401 | 429; retryAfterMs?: number }

export interface RemoteAccessGateOptions {
  now?: () => number
  sessionTtlMs?: number
  maxSessions?: number
  /** 前几次输错不罚 */
  freeFailures?: number
}

/** 连错之后最多等这么久 */
const MAX_LOCK_MS = 15 * 60 * 1000

export class RemoteAccessGate {
  private readonly sessions = new Map<string, number>()
  private failures = 0
  private lockedUntil = 0
  private readonly now: () => number
  private readonly sessionTtlMs: number
  private readonly maxSessions: number
  private readonly freeFailures: number

  constructor(private readonly config: RemoteAccessConfig, options: RemoteAccessGateOptions = {}) {
    this.now = options.now ?? Date.now
    this.sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 3600 * 1000
    this.maxSessions = options.maxSessions ?? 20
    this.freeFailures = options.freeFailures ?? 5
  }

  get port(): number {
    return this.config.port
  }

  hostAllowed(host: string | string[] | undefined): boolean {
    if (!this.config.host) return true
    const value = (Array.isArray(host) ? host[0] : host)?.toLowerCase()
    return value === this.config.host
  }

  /** 一次只验一个：并发打进来的猜测也得排队，连错的等待才拦得住 */
  private queue: Promise<unknown> = Promise.resolve()

  login(passcode: unknown): Promise<RemoteLoginResult> {
    const run = this.queue.then(() => this.attempt(passcode))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async attempt(passcode: unknown): Promise<RemoteLoginResult> {
    const now = this.now()
    if (now < this.lockedUntil) return { ok: false, status: 429, retryAfterMs: this.lockedUntil - now }
    const expected = Buffer.from(this.config.hash, 'base64')
    let matched = false
    if (typeof passcode === 'string' && passcode.length > 0 && passcode.length <= 200) {
      const derived = await scrypt(normalizePasscode(passcode), Buffer.from(this.config.salt, 'base64'), expected.length)
      matched = derived.length === expected.length && timingSafeEqual(derived, expected)
    }
    if (!matched) {
      this.failures += 1
      const over = this.failures - this.freeFailures
      if (over > 0) {
        this.lockedUntil = this.now() + Math.min(1000 * 2 ** (over - 1), MAX_LOCK_MS)
        return { ok: false, status: 429, retryAfterMs: this.lockedUntil - this.now() }
      }
      return { ok: false, status: 401 }
    }
    this.failures = 0
    this.lockedUntil = 0
    this.prune(now)
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    const token = randomBytes(32).toString('base64url')
    const expiresAt = now + this.sessionTtlMs
    this.sessions.set(token, expiresAt)
    return { ok: true, token, expiresAt }
  }

  private tokenFrom(headers: IncomingHttpHeaders): string | undefined {
    const value = headers[REMOTE_AUTH_HEADER]
    const token = Array.isArray(value) ? value[0] : value
    return token && TOKEN_PATTERN.test(token) ? token : undefined
  }

  authenticate(headers: IncomingHttpHeaders): boolean {
    const token = this.tokenFrom(headers)
    if (!token) return false
    const expiresAt = this.sessions.get(token)
    if (expiresAt === undefined) return false
    if (this.now() >= expiresAt) {
      this.sessions.delete(token)
      return false
    }
    return true
  }


  private prune(now: number): void {
    this.sessions.forEach((expiresAt, token) => { if (now >= expiresAt) this.sessions.delete(token) })
  }
}
