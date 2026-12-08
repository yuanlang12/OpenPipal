/**
 * 跨会话（所有者 2026-09-16）：一条对话里的 AI 能看到这台机器上的其他单对话——列出来、读记录、发消息过去。
 * 多线程任务要互通进展时用（"问问那边做到哪了""把结论抄给另一条"）。
 *
 * 边界：
 *   - 团队话题不在范围（不列、不读、不发）——团队内部的协作走交接（subagent + pal），有自己的边界与预算。
 *   - 只经会话存储 API，不碰会话文件（pi-security 把读别的会话文件判为 risky，这条路不走文件）。
 *   - send 的对方在**它自己的对话**里跑一轮（照搬定时任务的无头跑法：source='scheduler'，没有 ask_user /
 *     截图这类要人在场的工具），回复带回给发送方；对方正忙就排到它这轮之后、立即返回"已排队"。
 *   - 乒乓保护：消息带跳数，超过 PEER_MAX_HOPS 就拒发——两条对话互相触发不会无限跑（能力拐杖，见 mechanism-registry）。
 *
 * 不新造 IPC 前缀：对方跑完只发一个 conv:peer-turn 让界面刷新 / 点亮未读；消息落盘走 appendMessages（与定时任务同一条路）。
 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import {
  appendMessages, beginConversationOperation, finishConversationOperation, getConversation,
  getConversationMessagesSerialized, listConversationsCached, shouldReplayStoredMessage,
  type ConversationSummary, type StoredMessage
} from './conversation-service'
import { acquireConversationExecution, getConversationExecution } from './conversation-execution-coordinator'
import { resolveAgentOverrides } from './agent-overrides'
import type { AgentOverrides, ChatMessage, OpenPipalAgentRuntime } from './agent-runtime/contracts'
import { createTranscriptCollector, hookNoticeToStoredMessage, type TranscriptEntry } from './pi-event-adapter'
import { getAgent } from './agent-registry'
import { teamHaltReason } from './team-store'
import { PEER_MESSAGE_KIND, composePeerMessage } from '../shared/peer-message-contract'
import { THREAD_BRIEF_KIND } from '../shared/team-thread'

export { PEER_MESSAGE_KIND }
/** 对话之间最多来回几跳（A→B 是 1 跳，B 在回复里再 send 给 C 是 2 跳…） */
export const PEER_MAX_HOPS = 4
/** 发送方等对方回复的上限；超过就放弃这次等待（对方那轮会被中止，已经做过的部分照样落进它的对话） */
export const PEER_REPLY_TIMEOUT_MS = 5 * 60_000
/** 对方正忙时排队送达的上限：忙完就轮到它，但不会无限期挂着 */
const QUEUED_DELIVERY_TIMEOUT_MS = 30 * 60_000
const LIST_LIMIT = 40
const READ_DEFAULT_LIMIT = 30
const READ_MESSAGE_CHARS = 1200
const READ_TOOL_CHARS = 160

// ---- 跳数：只在进程内记，跟着"由 peer 触发的那一轮"活 ----
const inboundHops = new Map<string, number>()
/** 这条对话当前这一轮是被别的对话发消息触发的第几跳（用户自己发起的对话 = 0） */
export function peerHopsOf(conversationId: string): number {
  return inboundHops.get(conversationId) ?? 0
}

// ---- 运行时接入：由入口（ipc-handlers）注入，这个模块不 import agent-runtime 索引——
// 产品工具在 pi-core 的源码图里，索引会把 legacy 运行时（pi-coding-agent）整条拖进来（agent-runtime-boundary 测试钉着） ----
let runtimeGetter: (() => Promise<Pick<OpenPipalAgentRuntime, 'agentChat'>>) | null = null
export function setPeerRuntime(getter: () => Promise<Pick<OpenPipalAgentRuntime, 'agentChat'>>): void {
  runtimeGetter = getter
}

// ---- 界面通知 ----
let windowGetter: (() => BrowserWindow | null) | null = null
export function setPeerTurnWindowGetter(getter: () => BrowserWindow | null): void {
  windowGetter = getter
}
// 不在这个窗口里的界面（走 HTTP 事件流的那些）也要知道：同一件事再喊给订阅的人
type PeerTurnListener = (conversationId: string, from: string) => void
const peerTurnListeners = new Set<PeerTurnListener>()
export function onPeerTurn(listener: PeerTurnListener): () => void {
  peerTurnListeners.add(listener)
  return () => { peerTurnListeners.delete(listener) }
}
function notifyPeerTurn(conversationId: string, from: string): void {
  const win = windowGetter?.()
  if (win && !win.isDestroyed()) win.webContents.send('conv:peer-turn', conversationId, from)
  peerTurnListeners.forEach(listener => {
    try { listener(conversationId, from) } catch (err) { console.warn('[Peer] 通知订阅方失败:', (err as Error)?.message) }
  })
}

// ---- 展示辅助 ----
function agentLabel(summary: Pick<ConversationSummary, 'workspaceId' | 'agent' | 'role'>): string {
  return getAgent(summary.workspaceId ?? summary.agent ?? summary.role)?.name ?? summary.role
}
function conversationLabel(summary: ConversationSummary | undefined, fallbackId: string): string {
  return summary ? `「${summary.title}」（${agentLabel(summary)}）` : `对话 ${fallbackId.slice(0, 8)}`
}
function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}
function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 与 scheduler.storedMessageToChatMessage 同一口径（那边是私有函数；这里是同一件事的另一条无头入口） */
function storedToChat(message: StoredMessage): ChatMessage {
  if (message.role === 'tool') {
    return { id: message.id, role: 'tool', content: message.content, toolName: message.toolName, toolCallId: message.toolCallId, toolArgs: message.modelToolArgs ?? message.toolArgs }
  }
  return {
    id: message.id, role: message.role, content: message.content, messageKind: message.messageKind,
    screenshot: message.screenshot, screenshotRef: message.screenshotRef, images: message.images, imagePaths: message.imagePaths, fileAttachments: message.fileAttachments
  }
}

// ---- list ----
export interface PeerConversation {
  id: string
  title: string
  agent: string
  updatedAt: number
  messageCount: number
  busy: boolean
  self: boolean
}

/** 其他单对话（团队话题一律不出现），最近更新的在前 */
export function listPeerConversations(selfId?: string, limit = LIST_LIMIT): PeerConversation[] {
  return listConversationsCached()
    .filter(c => !c.teamId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map(c => ({
      id: c.id, title: c.title, agent: agentLabel(c), updatedAt: c.updatedAt, messageCount: c.messageCount,
      busy: !!getConversationExecution(c.id), self: c.id === selfId
    }))
}

export function formatPeerList(items: PeerConversation[]): string {
  if (items.length === 0) return '这台机器上还没有别的对话。'
  return items.map(c =>
    `- ${c.id} · ${c.title} · ${c.agent} · ${formatTime(c.updatedAt)} · ${c.messageCount} 条${c.busy ? ' · 正在运行' : ''}${c.self ? ' · （当前对话）' : ''}`
  ).join('\n')
}

// ---- read ----
type PeerResult<T> = ({ ok: true } & T) | { ok: false; error: string }

async function peerTarget(conversationId: string): Promise<PeerResult<{ conversation: NonNullable<Awaited<ReturnType<typeof getConversation>>> }>> {
  const conversation = await getConversation(conversationId)
  if (!conversation) return { ok: false, error: `对话 ${conversationId} 不存在（用 list 看有哪些）` }
  if (conversation.teamId) return { ok: false, error: '项目里的对话不在跨会话范围里' }
  return { ok: true, conversation }
}

/** 读一条对话最近的记录：用户 / 助手的文字照录（截断），工具调用压成一行 */
export async function readPeerConversation(conversationId: string, limit = READ_DEFAULT_LIMIT): Promise<PeerResult<{ text: string }>> {
  const target = await peerTarget(conversationId)
  if (!target.ok) return target
  return { ok: true, text: await formatConversationRecord(target.conversation, limit) }
}

/** 一条对话最近的记录压成文字（跨会话 read 与团队任务 read 共用；该不该读由调用方先判） */
export async function formatConversationRecord(conversation: { id: string; title: string; updatedAt: number; workspaceId?: string; agent?: string; role: string }, limit = READ_DEFAULT_LIMIT): Promise<string> {
  const conversationId = conversation.id
  const summary = listConversationsCached().find(c => c.id === conversationId)
  const label = agentLabel(summary ?? conversation)
  const all = (await getConversationMessagesSerialized(conversationId))
    .filter(shouldReplayStoredMessage)
    .filter(m => m.messageKind !== 'runtime-context')
  const shown = all.slice(-Math.max(1, Math.min(limit, 200)))
  const lines = shown.map(m => {
    if (m.role === 'tool') return `[工具 ${m.toolName ?? '?'}] ${clip(m.content, READ_TOOL_CHARS)}`
    if (m.role === 'assistant') return `[${label}] ${clip(m.content, READ_MESSAGE_CHARS)}`
    const who = m.messageKind === PEER_MESSAGE_KIND ? '来自其他对话' : m.messageKind === 'task-trigger' ? '任务触发' : m.messageKind === THREAD_BRIEF_KIND ? '主对话' : '用户'
    return `[${who}] ${clip(m.content, READ_MESSAGE_CHARS)}`
  })
  const header = `「${conversation.title}」· ${label} · 更新于 ${formatTime(conversation.updatedAt)} · 共 ${all.length} 条${getConversationExecution(conversationId) ? ' · 正在运行' : ''}`
  const body = lines.length ? lines.join('\n') : '（还没有消息）'
  return `${header}\n--- 最近 ${shown.length} 条 ---\n${body}`
}

// ---- send ----
export type SendPeerResult =
  | { status: 'replied'; reply: string }
  | { status: 'queued' }
  | { status: 'error'; error: string }

export interface SendPeerOptions {
  fromConversationId: string
  toConversationId: string
  text: string
  /** 发送方那条工具调用的 signal：发送方被中止，等待也一起停 */
  signal?: AbortSignal
}

/**
 * 发消息到另一条对话：对方空闲 → 在它那边跑一轮、等回复（最长 PEER_REPLY_TIMEOUT_MS）；
 * 对方正忙 → 排到它这轮之后送达，立即返回 queued（结果之后用 read 看）。
 */
export async function sendPeerMessage(options: SendPeerOptions): Promise<SendPeerResult> {
  const { fromConversationId, toConversationId, text } = options
  if (!text.trim()) return { status: 'error', error: '消息内容是空的' }
  if (toConversationId === fromConversationId) return { status: 'error', error: '不能发给当前对话自己' }
  const target = await peerTarget(toConversationId)
  if (!target.ok) return { status: 'error', error: target.error }
  const hops = peerHopsOf(fromConversationId) + 1
  if (hops > PEER_MAX_HOPS) {
    return { status: 'error', error: `对话之间已经来回 ${PEER_MAX_HOPS} 跳，停止转发（避免两条对话互相无限触发）。要继续请让用户来推动。` }
  }
  const fromLabel = conversationLabel(listConversationsCached().find(c => c.id === fromConversationId), fromConversationId)
  const delivery = { toConversationId, fromConversationId, fromLabel, content: composePeerMessage(fromLabel, fromConversationId, text), hops }

  if (getConversationExecution(toConversationId)) {
    void deliverPeerMessage({ ...delivery, timeoutMs: QUEUED_DELIVERY_TIMEOUT_MS }).then(result => {
      if (result.status === 'error') console.warn(`[Peer] 排队送达 ${toConversationId.slice(0, 8)} 失败: ${result.error}`)
    })
    return { status: 'queued' }
  }
  return deliverPeerMessage({ ...delivery, timeoutMs: PEER_REPLY_TIMEOUT_MS, signal: options.signal })
}

interface Delivery {
  toConversationId: string
  fromConversationId: string
  fromLabel: string
  content: string
  hops: number
  timeoutMs: number
  signal?: AbortSignal
}

async function deliverPeerMessage(d: Delivery): Promise<SendPeerResult> {
  const result = await runHeadlessTurn({
    conversationId: d.toConversationId,
    content: d.content,
    messageKind: PEER_MESSAGE_KIND,
    ownerId: `peer:${d.fromConversationId}`,
    timeoutMs: d.timeoutMs,
    timeoutMessage: `等对方回复超过 ${Math.round(d.timeoutMs / 60_000)} 分钟，放弃`,
    signal: d.signal,
    failureCode: 'PEER_TURN_FAILED',
    onStart: () => { inboundHops.set(d.toConversationId, d.hops) },
    onEnd: () => { inboundHops.delete(d.toConversationId) }
  })
  if (!result.ok) return { status: 'error', error: result.error }
  notifyPeerTurn(d.toConversationId, d.fromLabel)
  return { status: 'replied', reply: result.reply.trim() || '（对方这一轮只有工具结果，没有文字回复；用 read 看细节）' }
}

// ---- 无头跑一轮：跨会话 send 与团队任务（team-threads）共用 ----

export interface HeadlessTurn {
  conversationId: string
  /** 作为一条用户消息进这条对话。给函数就等拿到执行权那一刻再算（排队期间又攒下的内容能并进同一条） */
  content: string | (() => string)
  messageKind: string
  /** 进执行租约的 ownerId：谁触发的这一轮（peer:<对话 id> / thread:<对话 id>） */
  ownerId: string
  timeoutMs: number
  timeoutMessage: string
  /** 触发方的 signal：触发方被中止，这一轮也停 */
  signal?: AbortSignal
  failureCode: string
  /** 拿到执行权、开跑之前 */
  onStart?: () => void
  /** 这一轮结束之后（无论成败；没拿到执行权也会调） */
  onEnd?: () => void
  /** 运行时吐出的每个事件（团队任务拿它记"正在做哪一步"给界面看）；抛错不影响这一轮 */
  onEvent?: (event: { type: string; [key: string]: unknown }) => void
}

/**
 * persisted：这一轮没跑完，但交来的那条话和已经做过的部分已经落进对话（runHeadlessTurn 里那段说明）——
 * 调用方别再补记那条话；要接着跑，也别把它再发一遍
 */
export type HeadlessTurnResult = { ok: true; reply: string } | { ok: false; error: string; aborted: boolean; persisted?: true }

type TranscriptCollector = ReturnType<typeof createTranscriptCollector>

/** 一轮的落盘消息：交来的那条话、运行时快照、按先后的正文 / 工具 / 规则提醒（跑完和中途断了共用） */
function turnMessages(t: HeadlessTurn, content: string, startedAt: number, collector: TranscriptCollector, transcript: TranscriptEntry[]): StoredMessage[] {
  const messages: StoredMessage[] = [{ id: randomUUID(), role: 'user', content, timestamp: startedAt, messageKind: t.messageKind }]
  const rc = collector.finishRuntimeContext()
  if (rc) messages.push({ id: randomUUID(), role: 'user', content: rc.text, timestamp: rc.timestamp, messageKind: 'runtime-context' })
  for (const entry of transcript) {
    const timestamp = Date.now()
    if (entry.kind === 'hook') { messages.push(hookNoticeToStoredMessage(entry.notice, timestamp)); continue }
    messages.push(entry.kind === 'tool'
      // 卡片数据进 toolArgs（界面画交接卡 / 任务卡、评测算成员用量都读它），给模型回放的入参另存 modelToolArgs——和桌面对话落盘同一个口径
      ? { id: randomUUID(), role: 'tool', content: entry.content, timestamp, toolName: entry.toolName, toolCallId: entry.toolCallId, toolArgs: entry.cardArgs ?? entry.toolArgs, ...(entry.cardArgs ? { modelToolArgs: entry.toolArgs } : {}), ...(entry.searchResults ? { searchResults: entry.searchResults } : {}) }
      : { id: randomUUID(), role: 'assistant', content: entry.content, timestamp })
  }
  return messages
}

/**
 * 一轮没跑完时记录里那一条，和桌面入口（渲染层 chatStore.onStreamEnd）同一个口径：
 * 出错 = 没说完的那段 + `[Error] 原因`，incomplete / stream-error，syntheticErrorOffset 指着 [Error]（界面据此翻成「错误」）；
 * 被停下 = 只留没说完的那段，incomplete / aborted，一个字没说就不记。incomplete 只给人看，不回放给模型
 */
export function interruptedMessage(error: string, stopped: boolean, tail = ''): StoredMessage | null {
  const base = { id: randomUUID(), role: 'assistant' as const, timestamp: Date.now(), messageKind: 'incomplete' }
  if (stopped) return tail ? { ...base, content: tail, messageSubtype: 'aborted' } : null
  const separator = tail ? '\n\n' : ''
  return { ...base, content: `${tail}${separator}[Error] ${error}`, messageSubtype: 'stream-error', syntheticErrorOffset: tail.length + separator.length }
}

/**
 * 这一轮中途出错 / 超时 / 被停下：交来的话、有结果的工具调用、说完的话照样落盘，再标一条中断。
 * 没有结果的工具调用（半截的那一步）不记——落盘的每条工具消息回放时都是"调用 + 结果"成对的，序列始终合法。
 * 一步都还没做成就断的不落盘（和以前一样：调用方原样重发那条话就行）。返回落没落盘
 */
async function persistInterrupted(t: HeadlessTurn, turn: { content: string; startedAt: number; collector: TranscriptCollector }, error: string, stopped: boolean): Promise<boolean> {
  const { entries, tail } = turn.collector.finishInterrupted()
  if (!entries.length && !tail) return false
  const marker = interruptedMessage(error, stopped, tail)
  try {
    return await appendMessages(t.conversationId, [...turnMessages(t, turn.content, turn.startedAt, turn.collector, entries), ...(marker ? [marker] : [])])
  } catch (err) {
    console.warn(`[Peer] 对话 ${t.conversationId.slice(0, 8)} 没跑完的那一轮落盘失败:`, (err as Error)?.message)
    return false
  }
}

/**
 * 在一条对话里无人值守地跑一轮（照搬定时任务的跑法：source='scheduler'，没有 ask_user / 截图这类要人在场的工具）：
 * 排到它当前这一轮之后 → 带着历史跑 → 整轮记录落盘。对话正忙就等（FIFO）。
 * 中途出错、超时、被触发方中止：已经做过的部分照样落盘、按桌面口径标一条中断（persistInterrupted），下一轮看得到；
 * 还在排队、或一步都还没做成就断了的，不落盘。
 */
export async function runHeadlessTurn(t: HeadlessTurn): Promise<HeadlessTurnResult> {
  const controller = new AbortController()
  // 超时也是中止，但记录里按出错标（带上原因），不按"被停下"标
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort(new Error(t.timeoutMessage)) }, t.timeoutMs)
  const onExternalAbort = (): void => controller.abort(t.signal?.reason ?? new Error('发送方已中止'))
  if (t.signal?.aborted) onExternalAbort()
  else t.signal?.addEventListener('abort', onExternalAbort, { once: true })

  let lease: Awaited<ReturnType<typeof acquireConversationExecution>> | null = null
  let runId: string | null = null
  let outcome: 'completed' | 'aborted' | 'failed' = 'completed'
  let failure: Error | undefined
  /** 开跑之后才有：这一轮交来的话和它的记录 */
  let turn: { content: string; startedAt: number; collector: TranscriptCollector } | null = null
  let appended = false
  try {
    lease = await acquireConversationExecution({
      conversationId: t.conversationId,
      owner: { entrypoint: 'scheduler', ownerId: t.ownerId },
      policy: 'wait',
      signal: controller.signal
    })
    const conversation = await getConversation(t.conversationId)
    if (!conversation) throw new Error('对方对话已不存在')
    // 团队停着（暂停 / 归档）：排队排到这会儿的、别的对话发来的，都不跑
    const halt = teamHaltReason(conversation.teamId)
    if (halt) throw new Error(halt)
    runId = await beginConversationOperation(t.conversationId, 'scheduler')
    t.onStart?.()

    const overrides: AgentOverrides = resolveAgentOverrides({
      workspaceId: conversation.workspaceId,
      conversationId: t.conversationId,
      conversationConfig: conversation.config
    }) ?? { systemPrompt: '', conversationId: t.conversationId }
    const startedAt = Date.now()
    const content = typeof t.content === 'function' ? t.content() : t.content
    const trigger: ChatMessage = { id: randomUUID(), role: 'user', content, messageKind: t.messageKind }
    const history = (await getConversationMessagesSerialized(t.conversationId))
      .filter(shouldReplayStoredMessage)
      .map(storedToChat)
      .concat(trigger)

    const collector = createTranscriptCollector()
    turn = { content, startedAt, collector }
    if (!runtimeGetter) throw new Error('跨会话运行时未接入（setPeerRuntime）')
    const runtime = await runtimeGetter()
    for await (const event of runtime.agentChat(history, lease.signal, 'scheduler', overrides)) {
      // 停下之后还吐出来的不算这一轮做过的（桌面入口同样在中止后不再收事件）
      if (lease.signal.aborted) break
      if (event.type === 'error') throw new Error(String((event as { content?: unknown }).content ?? '').trim() || '对方的 Agent 运行失败')
      try { t.onEvent?.(event as never) } catch { /* 旁听的人出错不连累这一轮 */ }
      collector.feed(event)
    }
    if (lease.signal.aborted) throw (lease.signal.reason instanceof Error ? lease.signal.reason : new Error('对方这一轮被中止'))

    const reply = collector.finish()
    appended = true
    const persisted = await appendMessages(t.conversationId, turnMessages(t, content, startedAt, collector, collector.finishTranscript()))
    if (!persisted) throw new Error('对方对话已不存在，消息没能保存')
    return { ok: true, reply }
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err))
    outcome = controller.signal.aborted || lease?.signal.aborted ? 'aborted' : 'failed'
    // 还拿着执行权：落盘排在下一个拿到它的人之前
    const persisted = turn && !appended ? await persistInterrupted(t, turn, failure.message, outcome === 'aborted' && !timedOut) : false
    return { ok: false, error: failure.message, aborted: outcome === 'aborted', ...(persisted ? { persisted: true as const } : {}) }
  } finally {
    clearTimeout(timer)
    t.signal?.removeEventListener('abort', onExternalAbort)
    t.onEnd?.()
    if (runId) await finishConversationOperation(t.conversationId, runId, outcome, failure ? { code: t.failureCode, message: failure.message } : undefined).catch(() => { /* 标记失败不影响结果 */ })
    lease?.release()
  }
}

/** 对话跑完一轮无头回合后让界面刷新 / 点亮未读（团队任务与主对话也走这一条，不新造 IPC） */
export function notifyHeadlessTurn(conversationId: string, from: string): void {
  notifyPeerTurn(conversationId, from)
}
