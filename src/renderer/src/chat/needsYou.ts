/**
 * 「需要你」—— AI 停下来等人的那几种时刻，统一算成一张待办清单，由输入框上方的同一张卡呈现
 * （components/needs-you/）。规范见 docs/claude/design-system.md §5。
 * 问卷（questions）是例外：题在右侧面板里整页填，卡上只在它不在眼前时留一行入口。
 *
 * 四种来源，数据和落盘都没动，这里只管「现在等你处理的是哪一件」：
 *   - permission：AI 要做一件得你点头的事（对话记录里一条 permission_request 消息，状态 pending）。
 *     只认**还在等**的（chatStore.inlinePermissionRequests 里登记在册）：上次没等到回答就结束的请求，
 *     记录里状态还是 pending，但已经没有人在等它了，不能再摆出来要人点。
 *   - choice / form：AI 用 ask_user 提的问（带选项 / 带要填的几项），后面还没有用户消息。
 *   - questions：AI 用 questions_v2 发来的问卷（chatStore.pendingQuestionsV2），或者正在生成中的那一份。
 *
 * 纯函数，不读 store；单测在 tests/unit/needs-you.test.ts。
 */
import type { ChatMessage, PermissionRequestData } from '../types'
import { getMessageKind } from './messages'

export interface AskOption { label: string; value: string }
export interface AskField {
  label: string
  placeholder?: string
  /** text（默认）/ textarea / select；不认识的按 text */
  type?: string
  options?: string[]
  required?: boolean
}

export type NeedsYouRequest =
  /** via：inline = 对话流里的请求（常态）；modal = 主进程没有内联通道时的后备通道，应答走另一条 IPC */
  | { kind: 'permission'; key: string; request: PermissionRequestData; via: 'inline' | 'modal' }
  | { kind: 'choice'; key: string; question: string; options: AskOption[] }
  | { kind: 'form'; key: string; question: string; fields: AskField[] }
  | { kind: 'questions'; key: string; title: string; questions: unknown[]; streaming: boolean }

/** 这条权限请求还没有结论（记录里的状态）。在不在等，另看 isLive。 */
export function isUnresolvedPermission(message: ChatMessage): boolean {
  return !!message.permissionRequest && (message.permissionStatus ?? 'pending') === 'pending'
}

/** 带选项或要填的几项的提问。只有一句问话的不算——那就是一条普通的回答，照常在对话里显示。 */
export function isStructuredAsk(message: ChatMessage): boolean {
  return getMessageKind(message) === 'ask_user' && (!!message.askOptions?.length || !!message.askFields?.length)
}

/**
 * 还没被回答的那条提问：从后往前找，碰到用户消息就停——后面只要有用户消息，就算答过了
 * （和 groupTurns 判「已解决」是同一条规则，两边不能各说各的）。
 */
export function pendingAskMessage(messages: ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (getMessageKind(message) === 'user') return null
    if (isStructuredAsk(message)) return message
  }
  return null
}

export interface NeedsYouInput {
  messages: ChatMessage[]
  /** 还在等的权限请求（requestId 在册） */
  isLivePermission: (requestId: string) => boolean
  /** 后备通道来的权限请求（不在对话记录里） */
  modalPermission?: PermissionRequestData | null
  /** 这条对话待答的一组题 */
  pendingQuestions?: { artifactId: string; title: string; questions: unknown[] } | null
  /** 正在生成中的一组题（题目还在一道道到） */
  streamingQuestions?: { title: string; questions: unknown[] } | null
}

/**
 * 现在等你处理的事，按该先处理的顺序排。卡一次只摆第一件，其余的记个数。
 * 权限在前：那时 AI 正卡在半路上等着；提问和问答出现时这一轮已经停下了。
 */
export function collectNeedsYou(input: NeedsYouInput): NeedsYouRequest[] {
  const requests: NeedsYouRequest[] = []
  for (const message of input.messages) {
    const request = message.permissionRequest
    if (request && isUnresolvedPermission(message) && input.isLivePermission(request.requestId)) {
      requests.push({ kind: 'permission', key: `permission:${request.requestId}`, request, via: 'inline' })
    }
  }
  if (input.modalPermission) {
    requests.push({ kind: 'permission', key: `permission:${input.modalPermission.requestId}`, request: input.modalPermission, via: 'modal' })
  }
  if (input.streamingQuestions) {
    requests.push({ kind: 'questions', key: 'questions:streaming', title: input.streamingQuestions.title, questions: input.streamingQuestions.questions, streaming: true })
  } else if (input.pendingQuestions) {
    requests.push({ kind: 'questions', key: `questions:${input.pendingQuestions.artifactId}`, title: input.pendingQuestions.title, questions: input.pendingQuestions.questions, streaming: false })
  }
  const ask = pendingAskMessage(input.messages)
  if (ask) {
    const question = ask.askQuestion || ask.content || ''
    if (ask.askFields?.length) requests.push({ kind: 'form', key: `ask:${ask.id}`, question, fields: ask.askFields })
    else if (ask.askOptions?.length) requests.push({ kind: 'choice', key: `ask:${ask.id}`, question, options: ask.askOptions })
  }
  return requests
}

/**
 * 这条消息此刻由输入框上方的卡负责，对话流里不再画一遍。
 * （已有结论的权限请求、答过的提问照常进过程清单，各留一行记录。）
 */
export function isShownInNeedsYouDock(message: ChatMessage, isLivePermission: (requestId: string) => boolean, pendingAskId: string | null): boolean {
  if (message.permissionRequest) return isUnresolvedPermission(message) && isLivePermission(message.permissionRequest.requestId)
  return pendingAskId !== null && message.id === pendingAskId
}

/** 要执行的东西本身（命令、代码）整条给人看：只露开头一截，点头的人看不到后半句在干什么（2026-12-08 实案：触发确认的 rm 在命令末尾，被截掉了）。 */
const EXECUTED_ARG_KEYS = new Set(['command', 'code'])

/** 给人看的参数：空值不列；要执行的命令 / 代码整条给（卡片里那块灰底自己会滚，上限 4000 字），其余每项最多 120 个字。 */
export function permissionArgEntries(args: Record<string, unknown> | undefined): Array<{ key: string; value: string }> {
  return Object.entries(args || {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
      const limit = EXECUTED_ARG_KEYS.has(key) ? 4000 : 120
      return { key, value: text.length > limit ? `${text.slice(0, limit)}…` : text }
    })
}

/** 这条请求有多重：danger = 不可逆 / 越权（红）；delete = 会删文件（每次都问，但不叫它高风险）；normal = 其余。 */
export function permissionSeverity(request: PermissionRequestData): 'danger' | 'delete' | 'normal' {
  if (request.reason.includes('危险')) return 'danger'
  if (request.reason.includes('删除')) return 'delete'
  return 'normal'
}

/** 给不给「本次对话都允许」：会删东西的每次都问；上网申请（云电脑、本机都是）一个网站问一次（主进程也不认，见 pi-security）。 */
export function offersSessionAllow(request: PermissionRequestData): boolean {
  return permissionSeverity(request) === 'normal' && request.tool !== 'request_site_access'
}
