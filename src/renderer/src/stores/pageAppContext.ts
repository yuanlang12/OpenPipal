import { useAppStore } from './appStore'
import { useChatStore } from './chatStore'

/**
 * 整页打开的应用报给 AI 的「我现在什么状态」该进哪条对话。
 *
 * 对话里的应用天然属于那条对话；整页的应用不属于任何一条。入口规范（OpenAI 定、Claude 采用）的说法是
 * 「进当前这条对话」。所以：报的那一刻进当前对话；之后用户在这个应用上、或刚离开它不久时换到别的对话
 * （最常见的是看完应用点「新建对话」来问），把同一份状态再报给新的那条。主进程里内容没变不会重复带。
 *
 * 留在后台很久的应用不再跟：它的状态和用户此刻在聊的事多半无关，带上只是白花 token。
 */

interface Reported {
  serverName: string
  serverBinding: string
  toolName: string
  content?: unknown
  structuredContent?: unknown
}

/** 离开应用后还跟着换对话多久 */
const FOLLOW_AFTER_LEAVE_MS = 2 * 60_000

const reported = new Map<string, Reported>()
const leftAt = new Map<string, number>()

function visibleAppId(): string | null {
  const s = useAppStore.getState()
  return s.activeView === 'app' ? s.activeAppId : null
}

function send(ctx: Reported, conversationId: string): Promise<{ isError?: boolean }> {
  const api = (window as any).api
  if (typeof api?.updateMcpAppModelContext !== 'function') return Promise.resolve({ isError: true })
  return api.updateMcpAppModelContext(ctx.serverName, ctx.serverBinding, ctx.toolName, conversationId, ctx.content, ctx.structuredContent)
    .catch(() => ({ isError: true }))
}

/** 应用（此刻摆在用户面前的那一页）报了新状态 */
export async function reportPageAppContext(appId: string, ctx: Reported): Promise<{ isError?: boolean }> {
  if (visibleAppId() !== appId) return { isError: true }
  reported.set(appId, ctx)
  const conversationId = useChatStore.getState().activeConversationId
  // 还没有对话（刚启动就先开了应用）：先记着，用户开口时那条对话一出现就补上
  return conversationId ? send(ctx, conversationId) : {}
}

/** 这一页关掉了：它报过的状态不再跟着走 */
export function dropPageAppContext(appId: string): void {
  reported.delete(appId)
  leftAt.delete(appId)
}

let lastVisible = visibleAppId()
useAppStore.subscribe(() => {
  const now = visibleAppId()
  if (now === lastVisible) return
  if (lastVisible) leftAt.set(lastVisible, Date.now())
  lastVisible = now
})

useChatStore.subscribe((state, prev) => {
  const conversationId = state.activeConversationId
  if (!conversationId || conversationId === prev.activeConversationId || reported.size === 0) return
  const visible = visibleAppId()
  reported.forEach((ctx, appId) => {
    if (appId === visible || Date.now() - (leftAt.get(appId) ?? 0) < FOLLOW_AFTER_LEAVE_MS) void send(ctx, conversationId)
  })
})
