import type { TFunction } from 'i18next'
import { parsePeerMessage } from '../../../shared/peer-message-contract'
import { THREAD_BLOCKED_MARK, parseAutomationTrigger, parseThreadBrief, parseThreadReports } from '../../../shared/team-thread'

const BLOCKED_LINE = new RegExp(`^\\s*${THREAD_BLOCKED_MARK}\\s*`, 'i')
import type { ChatMessage } from '../types'
import { parseModelStallNotice, parseStreamRetryNotice } from '../../../shared/runtime-notice'

const QUESTIONS_ANSWERED = '[Questions answered]'
const ERROR_PREFIX = '[Error]'
const QUESTIONS_ANSWERED_TITLE = /^\[Questions answered\] \u95ee\u9898\u5361「([^\n]*)」(?=\n|$)/

/**
 * Convert only OpenPipal-owned transcript sentinels into localized display
 * chrome. The stored message and every dynamic title/error byte remain
 * unchanged so replay and model context stay protocol-compatible.
 */
export function formatMessageContentForDisplay(
  message: Pick<ChatMessage, 'role' | 'content' | 'messageKind' | 'messageSubtype' | 'syntheticErrorOffset'>,
  t: TFunction
): string {
  let display = message.content
  if (message.role === 'user' && message.messageKind === 'peer-message') {
    // 头尾两行是给模型看的说明；界面只留正文，来源另标
    display = parsePeerMessage(display)?.body ?? display
  } else if (message.role === 'user' && message.messageKind === 'thread-brief') {
    display = parseThreadBrief(display)?.body ?? display
  } else if (message.role === 'user' && message.messageKind === 'task-trigger') {
    // 团队主对话里自动化发来的：头一行（自动化的名字）另标，这里只留正文
    display = parseAutomationTrigger(display)?.body ?? display
  } else if (message.role === 'user' && message.messageKind === 'thread-report') {
    // 末尾那句是给主对话里的 AI 看的说明；界面每条任务一段：标题 · 结果，再是汇报正文
    const reports = parseThreadReports(display)
    if (reports.length) display = reports.map(r => `${r.title} · ${r.outcomeLabel}\n${r.text}`).join('\n\n')
  } else if (message.role === 'user') {
    const titled = QUESTIONS_ANSWERED_TITLE.exec(display)
    if (titled) {
      display = `${t('chat.message.questionsAnsweredWithTitle', { title: titled[1] })}${display.slice(titled[0].length)}`
    } else if (display === QUESTIONS_ANSWERED || display.startsWith(`${QUESTIONS_ANSWERED}\n`)) {
      display = `${t('chat.message.questionsAnswered')}${display.slice(QUESTIONS_ANSWERED.length)}`
    }
  }
  // 团队任务卡在主人身上时，回复第一行是给代码认的标记（shared/team-thread.ts）：换成一句人话，不原样露出
  if (message.role === 'assistant' && BLOCKED_LINE.test(display)) {
    display = display.replace(BLOCKED_LINE, `**${t('teamOverview.blockedPrefix')}**`)
  }
  if (
    message.role === 'assistant' &&
    message.messageKind === 'incomplete' &&
    message.messageSubtype === 'stream-error' &&
    Number.isInteger(message.syntheticErrorOffset) &&
    (message.syntheticErrorOffset as number) >= 0 &&
    (message.syntheticErrorOffset as number) + ERROR_PREFIX.length <= display.length &&
    display.slice(message.syntheticErrorOffset).startsWith(ERROR_PREFIX)
  ) {
    const offset = message.syntheticErrorOffset as number
    const rawBody = display.slice(offset + ERROR_PREFIX.length)
    // Runtime 自有的哨兵在这里翻译；网关原文（外部内容）仍逐字保留
    const stallSeconds = parseModelStallNotice(rawBody)
    // 默认阈值已是 5 分钟（对齐 pi）；"300 秒没有任何响应"读起来像机器在说话，整分钟用分钟说
    const body = stallSeconds === null
      ? rawBody
      : stallSeconds >= 120 && stallSeconds % 60 === 0
        ? ` ${t('runtimeChrome.errors.modelStallMinutes', { minutes: stallSeconds / 60 })}`
        : ` ${t('runtimeChrome.errors.modelStall', { seconds: stallSeconds })}`
    display = `${display.slice(0, offset)}[${t('chat.message.errorPrefix')}]${body}`
  }
  return display
}

export function injectNoticeContentForDisplay(message: Pick<ChatMessage, 'content' | 'messageSubtype'>, t: TFunction): string {
  if (message.messageSubtype === 'stream-retry') {
    const retry = parseStreamRetryNotice(message.content || '')
    if (retry) return t('chat.message.streamRetry', { attempt: retry.attempt, max: retry.maxRetries })
  }
  if (message.messageSubtype === 'steer') return t('chat.message.injectSteered')
  if (message.messageSubtype === 'queue') return t('chat.message.injectQueued')
  if (message.content === '↳ 已引导对话') return t('chat.message.injectSteered')
  if (message.content === '↳ 已加入跟单队列') return t('chat.message.injectQueued')
  return message.content
}
