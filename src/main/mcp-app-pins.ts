/**
 * 左栏钉住的应用 + 每个应用打开过几次（「最常用的 5 个」按它排）。
 *
 * 一个 JSON 文件，存在数据目录：钉了哪些、什么时候钉的、开过几次、最后一次什么时候。
 * 应用按 `<server>::<tool>` 认（连接身份每次重连都换，不能拿来当钥匙）。
 *
 * 钉住的每一条还留着它上次连着时的名字和图标：启动时 server 是一台台连上来的（自带的那批连完才轮到用户加的），
 * 左栏靠这份底稿一开窗就把钉住的应用摆出来，不用等连接、也不会连上一台就把下面的对话列表往下顶一截。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { dataPath } from './data-root'

export interface McpAppPinRecord {
  id: string
  pinnedAt: number
  title?: string
  serverName?: string
  toolName?: string
  icon?: string
}

interface PinStore {
  pins: McpAppPinRecord[]
  opens: Record<string, { count: number; last: number }>
}

const MAX_PINS = 50
const MAX_TRACKED = 200
const MAX_ICON_CHARS = 48_000

let cache: PinStore | null = null

function storePath(): string {
  return dataPath('mcp-app-pins.json')
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value && value.length <= max ? value : undefined

function load(): PinStore {
  if (cache) return cache
  cache = { pins: [], opens: {} }
  try {
    if (existsSync(storePath())) {
      const raw = JSON.parse(readFileSync(storePath(), 'utf-8'))
      const pins: McpAppPinRecord[] = (Array.isArray(raw?.pins) ? raw.pins : [])
        .filter((p: any) => typeof p?.id === 'string' && typeof p?.pinnedAt === 'number')
        .slice(0, MAX_PINS)
        .map((p: any) => ({
          id: p.id,
          pinnedAt: p.pinnedAt,
          title: text(p.title, 120),
          serverName: text(p.serverName, 200),
          toolName: text(p.toolName, 200),
          icon: text(p.icon, MAX_ICON_CHARS)
        }))
      cache = { pins, opens: raw?.opens && typeof raw.opens === 'object' ? raw.opens : {} }
    }
  } catch (error) {
    console.warn('[MCP Apps] 钉住记录读不出来，从空开始:', error)
  }
  return cache
}

function save(store: PinStore): void {
  const path = storePath()
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8')
  renameSync(tmp, path)
}

export interface McpAppPinState {
  pinned: boolean
  pinnedAt?: number
  opens: number
  lastOpenedAt?: number
}

export function getMcpAppPinStates(): Record<string, McpAppPinState> {
  const store = load()
  const out: Record<string, McpAppPinState> = {}
  for (const [id, o] of Object.entries(store.opens)) {
    out[id] = { pinned: false, opens: o.count, lastOpenedAt: o.last }
  }
  for (const pin of store.pins) {
    out[pin.id] = { ...(out[pin.id] ?? { opens: 0 }), pinned: true, pinnedAt: pin.pinnedAt }
  }
  return out
}

/** 钉住的应用和它们的底稿（名字、图标）；没连上的应用靠这个画 */
export function getPinnedMcpApps(): McpAppPinRecord[] {
  return load().pins
}

export function setMcpAppPinned(id: string, pinned: boolean): void {
  if (typeof id !== 'string' || !id || id.length > 300) return
  const store = load()
  const has = store.pins.some(p => p.id === id)
  if (pinned && !has) store.pins = [...store.pins, { id, pinnedAt: Date.now() }].slice(-MAX_PINS)
  else if (!pinned && has) store.pins = store.pins.filter(p => p.id !== id)
  else return
  save(store)
}

/** 连着的应用报上来时，把钉住那几条的底稿对齐成最新的；没变就不写盘（列表每次刷新都会走到这里） */
export function rememberPinnedMcpApps(
  apps: Array<{ id: string; title: string; serverName: string; toolName: string; icon?: string }>
): void {
  const store = load()
  if (store.pins.length === 0) return
  const live = new Map(apps.map(app => [app.id, app]))
  let changed = false
  for (const pin of store.pins) {
    const app = live.get(pin.id)
    if (!app) continue
    const icon = text(app.icon, MAX_ICON_CHARS)
    if (pin.title === app.title && pin.serverName === app.serverName && pin.toolName === app.toolName && pin.icon === icon) continue
    pin.title = app.title
    pin.serverName = app.serverName
    pin.toolName = app.toolName
    pin.icon = icon
    changed = true
  }
  if (changed) save(store)
}

/** 用户走进了这个应用一次（从左栏 / 插件页 / 对话卡片点进整页）。应用留在后台没关时再点回来也算 */
export function recordMcpAppOpen(id: string): void {
  if (typeof id !== 'string' || !id || id.length > 300) return
  const store = load()
  const prev = store.opens[id]
  store.opens[id] = { count: (prev?.count ?? 0) + 1, last: Date.now() }
  const ids = Object.keys(store.opens)
  if (ids.length > MAX_TRACKED) {
    // 只留最近打开过的那一批；钉住的不受影响（钉住记录单独存）
    ids.sort((a, b) => store.opens[b].last - store.opens[a].last).slice(MAX_TRACKED).forEach(k => delete store.opens[k])
  }
  save(store)
}

/** 单测用：换数据目录后丢掉缓存 */
export function resetMcpAppPinsCacheForTests(): void {
  cache = null
}
