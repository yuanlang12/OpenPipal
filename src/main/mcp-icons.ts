/**
 * MCP server 的图标（协议里的 `icons`）怎么变成界面能直接画的一张内嵌图片。
 *
 * 两种来历：
 *   - server 直接给了内嵌图片（data: URI）：挑一张就用，不联网。
 *   - 给的是网址：**连上的时候取一次、存在本机**（mcp-icons.json），之后画列表不再联网——
 *     画一遍列表就向各家发请求又慢、又等于告诉对方你打开了 App，所以绝不在界面里直接放网址。
 *
 * 取网上图标的边界（MCP 规范的安全建议）：只走 https、不带任何凭据、不跟跳转、限大小（边读边数，超了就断）、只收图片；
 * 只取公网上有名字的主机——IP、localhost、内网后缀一律不取，本机起的 server 也一样（别人塞一个内网地址过来不会去碰；
 * 只看名字，不查它解析到哪：名字指向内网的那种挡不住）；
 * 远程 server 的图标还必须在 server 自己的主机或它的子域名上。
 * Pal 做的应用不取（它们不联网：图标网址是模型写的，能把数据编进网址带出去）——调用方把关。
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { dirname } from 'path'
import { dataPath } from './data-root'

const INLINE_ICON = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/
const MAX_INLINE_ICON_CHARS = 48_000
const REMOTE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'])
const MAX_REMOTE_BYTES = 512 * 1024
const FETCH_TIMEOUT_MS = 5000
/** 取到的存 7 天；没取到的记 1 天（别每次开窗都去撞一个坏地址） */
const HIT_TTL_MS = 7 * 24 * 3600_000
const MISS_TTL_MS = 24 * 3600_000

/**
 * 从 `icons` 里挑一张内嵌图片(data: URI)。给了深浅两套的取浅色那张;界面只用 <img> 画,SVG 在 <img> 里不执行脚本。
 */
export function pickInlineIcon(icons: unknown): string | undefined {
  if (!Array.isArray(icons)) return undefined
  const usable = icons.filter((icon: any) => typeof icon?.src === 'string'
    && icon.src.length <= MAX_INLINE_ICON_CHARS && INLINE_ICON.test(icon.src))
  return (usable.find((icon: any) => icon.theme !== 'dark') ?? usable[0])?.src
}

/** 公网上有名字的主机：不是 IP（URL 会把各种写法的 IPv4 规整成点分十进制，IPv6 带方括号）、不是 localhost / 内网后缀、名字里有点 */
const isPublicHost = (host: string): boolean => host.includes('.') && !/^[\d.]+$/.test(host) && !host.startsWith('[')
  && !/(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host)
const hostOf = (url: string): string | null => {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    return parsed.protocol === 'https:' && isPublicHost(host) ? host : null
  } catch { return null }
}
/**
 * 同一家：就是 server 那台主机，或者它的子域名。兄弟域名（mcp.x.com 的图标放在 static.x.com）不算——
 * 「末两段一样」会把 a.github.io 和 b.github.io 这种互不相干的租户当成一家；要认兄弟域名得带一份公共后缀表，不值当。
 * 所以这条只会少取（退回现画的图标），不会取到别家去。
 */
const sameSite = (iconHost: string, serverHost: string): boolean => iconHost === serverHost || iconHost.endsWith(`.${serverHost}`)

/**
 * `icons` 里能去取的那个网址：https、公网主机；server 是远程的话还得和它同一家。没有就返回 undefined。
 * `serverUrl` 不给 = 本机起的 server（它本来就能自己联网，图标放公网上哪家都行）。
 */
export function remoteIconCandidate(icons: unknown, serverUrl?: string): string | undefined {
  if (!Array.isArray(icons)) return undefined
  const serverHost = serverUrl ? hostOf(serverUrl) : null
  if (serverUrl && !serverHost) return undefined
  const usable = icons.filter((icon: any) => {
    const host = typeof icon?.src === 'string' && icon.src.length <= 2048 ? hostOf(icon.src) : null
    return !!host && (!serverHost || sameSite(host, serverHost))
  })
  return (usable.find((icon: any) => icon.theme !== 'dark') ?? usable[0])?.src
}

export type IconFetcher = (url: string) => Promise<{ contentType: string; bytes: Buffer } | null>

/** 走 Electron 的网络栈（跟着系统代理）；不带凭据、不跟跳转、5 秒超时 */
const defaultFetcher: IconFetcher = async (url) => {
  const { net } = await import('electron')
  const response = await net.fetch(url, { redirect: 'error', credentials: 'omit', headers: { accept: 'image/*' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok || Number(response.headers.get('content-length') || 0) > MAX_REMOTE_BYTES) return null
  // 边读边数：对方不报长度（分块发）时也不会把一个大文件整个读进内存
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_REMOTE_BYTES) { await reader.cancel().catch(() => undefined); return null }
    chunks.push(Buffer.from(value))
  }
  return { contentType: (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(), bytes: Buffer.concat(chunks) }
}

/** 太大的位图缩成 128 见方再存（图标最大也就画 40px）；缩不了的（SVG、动图）就不要了 */
async function toInlineIcon(contentType: string, bytes: Buffer): Promise<string | undefined> {
  if (!REMOTE_TYPES.has(contentType) || bytes.length === 0 || bytes.length > MAX_REMOTE_BYTES) return undefined
  const direct = `data:${contentType};base64,${bytes.toString('base64')}`
  if (direct.length <= MAX_INLINE_ICON_CHARS) return direct
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') return undefined
  const { nativeImage } = await import('electron')
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return undefined
  const small = image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL()
  return small.length <= MAX_INLINE_ICON_CHARS ? small : undefined
}

type IconCache = Record<string, { icon: string; at: number }>
const cacheFile = (): string => dataPath('mcp-icons.json')
function readCache(): IconCache {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile(), 'utf-8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}
const inflight = new Map<string, Promise<string | undefined>>()

/** 把一个图标网址变成内嵌图片：本机存过就用存的，没存过取一次。取不到返回 undefined（界面退回现画的图标） */
export function fetchRemoteIcon(url: string, fetcher: IconFetcher = defaultFetcher, now = Date.now()): Promise<string | undefined> {
  const pending = inflight.get(url)
  if (pending) return pending
  const task = (async () => {
    const cached = readCache()[url]
    if (cached && now - cached.at < (cached.icon ? HIT_TTL_MS : MISS_TTL_MS)) return cached.icon || undefined
    const fetched = await fetcher(url).catch(() => null)
    const icon = fetched ? await toInlineIcon(fetched.contentType, fetched.bytes).catch(() => undefined) : undefined
    // 存之前重读一遍：几个 server 同时连上，各取各的，别互相盖掉
    const cache = readCache()
    cache[url] = { icon: icon ?? '', at: now }
    for (const key of Object.keys(cache)) if (now - cache[key].at > HIT_TTL_MS) delete cache[key]
    try {
      mkdirSync(dirname(cacheFile()), { recursive: true })
      writeFileSync(`${cacheFile()}.tmp`, JSON.stringify(cache))
      renameSync(`${cacheFile()}.tmp`, cacheFile())
    } catch { /* 存不上只是下次再取一遍 */ }
    return icon
  })().finally(() => { inflight.delete(url) })
  inflight.set(url, task)
  return task
}
