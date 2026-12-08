import { create } from 'zustand'
import type { PermissionRequestData } from '../types'

/** 「应用」= 带界面的 MCP 工具；entry 为真才能不经 AI 从左栏直接打开（也才能钉住） */
export interface McpAppItem {
  id: string
  serverName: string
  toolName: string
  title: string
  description: string
  entry: boolean
  /** 应用自己声明的图标（内嵌图片）；没有就画一个字块 */
  icon?: string
  /** 此刻那条连接的身份；server 重连后会变，开着的那一页据此知道自己过期了 */
  serverBinding: string
  pluginName?: string
  pinned: boolean
  pinnedAt?: number
  opens: number
  lastOpenedAt?: number
  /** ready = 连着；connecting = 启动时还没轮到它连；offline = 钉过，但它的服务现在没连上 */
  status: 'ready' | 'connecting' | 'offline'
  problem?: string
}

/** 左栏直接摆出来的个数，其余收进「更多」 */
export const SIDEBAR_APP_LIMIT = 5

/**
 * 钉住的应用按打开次数排（并列按先钉的在前）。只在列表重新拉取时排：
 * 点开一个应用不立刻重排，免得左栏在手底下跳。
 */
export function orderPinnedApps(apps: McpAppItem[]): McpAppItem[] {
  return apps
    .filter(app => app.pinned && app.entry)
    .sort((a, b) => (b.opens - a.opens) || ((a.pinnedAt ?? 0) - (b.pinnedAt ?? 0)))
}

/** 应用自己的 Pal 停下来等用户点头的一件事；plugin = 是哪个应用（插件）的 */
export interface PalPermissionRequest extends PermissionRequestData {
  plugin: string
}

interface AppsState {
  apps: McpAppItem[]
  loaded: boolean
  /** 应用的 Pal 正在等用户点头的事，先来的在前 */
  palRequests: PalPermissionRequest[]
  load: () => Promise<void>
  setPinned: (id: string, pinned: boolean) => Promise<void>
  respondPalRequest: (requestId: string, approved: boolean, forSession?: boolean) => void
}

let inFlight: Promise<void> | null = null
// 拉到一半又有人要拉（server 状态刚变）：手里这份可能已经旧了，拉完再拉一次
let stale = false
let subscribed = false

export const useAppsStore = create<AppsState>((set, get) => ({
  apps: [],
  loaded: false,
  palRequests: [],
  respondPalRequest: (requestId, approved, forSession) => {
    const request = get().palRequests.find(r => r.requestId === requestId)
    if (!request) return
    ;(window.api as any).respondPermissionInline?.(requestId, approved, forSession || undefined, request.executionId, request.conversationId)
    set({ palRequests: get().palRequests.filter(r => r.requestId !== requestId) })
  },
  load: () => {
    // server 连上 / 断开 / 重连时重新拉。挂在这里而不是某个组件上：挂靠的窄窗口里没有左栏，开着的应用页一样要知道
    if (!subscribed) {
      subscribed = true
      ;(window.api as any).onMcpServersUpdated?.(() => { void get().load() })
      ;(window.api as any).onMcpAppPalPermission?.((request: PalPermissionRequest) => {
        if (!request?.requestId || get().palRequests.some(r => r.requestId === request.requestId)) return
        set({ palRequests: [...get().palRequests, request] })
      })
    }
    if (inFlight) {
      stale = true
      return inFlight
    }
    inFlight = (async () => {
      try {
        do {
          stale = false
          const apps = await (window.api as any).listMcpApps?.()
          if (Array.isArray(apps)) set({ apps, loaded: true })
        } while (stale)
      } catch { /* 拿不到就保持上一份 */ } finally { inFlight = null }
    })()
    return inFlight
  },
  setPinned: async (id, pinned) => {
    // 先在界面上改掉，再落盘；落盘后重新拉一次，顺序以主进程为准
    set({ apps: get().apps.map(app => app.id === id ? { ...app, pinned, pinnedAt: pinned ? Date.now() : undefined } : app) })
    await (window.api as any).setMcpAppPinned?.(id, pinned)
    await get().load()
  }
}))
