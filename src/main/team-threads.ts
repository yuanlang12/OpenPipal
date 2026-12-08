/**
 * 团队（界面上叫「项目」）的任务（形状见 shared/team-thread.ts）：主对话里把活开成任务，任务在自己的对话里无人值守地跑，
 * 做完把汇报发回主对话、主对话再跑一轮决定下一步。两边是同一个 AI（所有者 2026-12-01：项目里没有成员和组长）。
 *
 * 复用，不另造：
 *   - 任务就是一条团队对话（teamId 相同，以默认助手跑），原有的完成标准卡关、成果卡在任务里照旧生效；
 *   - 跑法是 conversation-peer.runHeadlessTurn（与跨会话 send 同一条无头路；定时任务走 scheduler.runTask，是照同一个跑法另写的一份）；
 *   - 状态记在会话 config.teamThread（主进程独占的键），界面刷新走 conv:peer-turn，不新造 IPC 前缀；
 *   - 要主人出面时（任务卡住 / 出错 / 停在权限卡上，主对话处理完汇报）发系统通知：由入口注入（setThreadNotifier），这里不碰 electron。
 *
 * 三条边界：
 *   - 同时跑的任务数有上限（MAX_PARALLEL_THREADS）：每条任务是一整个 agent 循环，再多这台机器和模型额度都吃不消。永久架构。
 *   - 汇报 → 主对话 → 再派活 这条链在没有主人发话的情况下最多连着转 MAX_AUTO_TURNS 轮（能力拐杖，见 mechanism-registry；
 *     OPENPIPAL_TEAM_AUTO_TURNS=off 关掉）。
 *   - 团队停着（暂停 / 归档，team-store.teamHaltReason）：不开新任务、不发跟进；这时到的汇报只记进主对话、不让主对话跑一轮。
 *     按下暂停的那一刻由 stopTeamWork 把正在跑和排着队的都停下。永久架构（主人的总闸）。
 *   - 人可以直接在任务对话里说话（那就是普通的一轮）；那一轮的结果只记一笔进主对话（noteOwnerTurn），不让主对话再跑一轮——
 *     人已经在场，不需要主对话转述，也不该为此花一轮的钱。App 退出时没送到的汇报同样只补记（recoverTeamThreads）。
 */
import { mkdirSync, rmSync } from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai'
import {
  appendMessages, createConversation, deleteConversation, getConversation, listConversationsCached, mutateConversationConfig, peekConversation,
  type ConversationSummary
} from './conversation-service'
import { abortConversationExecution, acquireConversationExecution, getConversationExecution } from './conversation-execution-coordinator'
import { formatConversationRecord, interruptedMessage, notifyHeadlessTurn, runHeadlessTurn, type HeadlessTurnResult } from './conversation-peer'
import { checkTaskMerge, createTaskRepo, pickTaskRepo, readRepoRef } from './team-repo'
import { notifyTeamChanged, resolveTeamScope, teamHaltReason, type TeamScope } from './team-store'
import { loadConfig } from './config-manager'
import { DEFAULT_AGENT_ID } from '../shared/agent-identity'
import {
  MAX_PARALLEL_THREADS, THREAD_BRIEF_KIND, THREAD_REPORT_KIND, THREAD_RETRY_WAIT_FROM, composeThreadBrief, composeThreadFollowUp, composeThreadReports, parseThreadBrief, parseThreadReply, threadGroup,
  type TaskMergeCheck, type TeamThreadRecord, type ThreadGroup, type ThreadLive, type ThreadReport, type ThreadReportFooter
} from '../shared/team-thread'
import { parseModelStallNotice } from '../shared/runtime-notice'

export { MAX_PARALLEL_THREADS }
export const MAX_AUTO_TURNS = 8
/** 一条任务一轮最长跑多久（评测里一件完整的活 15–25 分钟） */
const THREAD_TURN_TIMEOUT_MS = 90 * 60_000
const REPORT_TURN_TIMEOUT_MS = 30 * 60_000
/**
 * 主对话处理汇报那一轮没跑成（不是被停下的，多半是网络断了一下）：隔一会儿再跑，最多再试两次，都不成才把汇报直接记进主对话等主人发话。
 * 2026-12-05 真模型对照实撞：一次 ECONNRESET，汇报只记进了主对话、主对话没回话也没合并，项目就停在那儿，主人不看不知道。
 * 那一轮做了几步才断的，汇报和做过的已经落盘：再跑时不重发汇报，只补一句事实（resumeMains）
 */
const REPORT_RETRIES = 2
let reportRetryMs = 60_000
const reportRetries = new Map<string, number>()
export function setReportRetryDelayForTest(ms: number): void { reportRetryMs = ms }
/** 主对话处理汇报那一轮做了几步才断：汇报已经跟着落进主对话，下一次接着跑不再重发汇报，只补一句事实（值是那次的出错原因） */
const resumeMains = new Map<string, string>()
/**
 * 任务那一轮因为模型服务的临时故障没跑完（2026-12-05 对照第一题：干了 14 分钟、改了 17 个文件，撞上 ECONNRESET）：
 * 做过的部分 runHeadlessTurn 已经落盘；隔 1 分钟、再隔 2 分钟各接着跑一次（和汇报重试同一个节奏），带着做过的、只补一句事实。
 * 主人停下、项目停着、额度 / 鉴权类错误、认不出的错误都不重试；都不成才和以前一样标成出错。永久架构（可靠性），见 mechanism-registry
 */
const THREAD_RETRIES = 2
let threadRetryMs = 60_000
export function setThreadRetryDelayForTest(ms: number): void { threadRetryMs = ms }
/** 在等着自动接着跑的那几条任务（它们的停止开关）：这时来了跟进就不等了，由跟进那一轮带着做过的接着来 */
const retryWaits = new Set<AbortController>()

/**
 * 是不是模型服务的临时故障（断线 / 超时 / 5xx / 限流）：用 Pi 自己的判定——运行时里一次请求断了要不要重连也是它判的，
 * 配额、余额、计费、鉴权（401 / 402 / 403）都不算；再加上运行时自己的"模型几分钟没响应"。
 * 认不出的（包括中文写的出错原因）不算：宁可停下等主人，也不替他在一个不会好的错误上再花一轮的钱
 */
export function isTransientModelFailure(error: string): boolean {
  if (parseModelStallNotice(error) !== null) return true
  // 判定只看 stopReason 和 errorMessage 两项
  return isRetryableAssistantError({ stopReason: 'error', errorMessage: error } as AssistantMessage)
}

/** 接着跑时补进对话的那一句（只说事实）。落成 task-trigger：模型读得到，界面不画，也不算主人的原话（见 noteOwnerWords） */
function resumeLine(error: string): string {
  const why = parseModelStallNotice(error) !== null ? '模型服务长时间没有响应' : error.replace(/\s+/g, ' ').trim().slice(0, 200)
  return `${RESUME_PREFIX} 上一轮模型服务临时出错（${why}），中断了。你做过的都在上面，接着做完。`
}
const RESUME_KIND = 'task-trigger'
const RESUME_PREFIX = '[OpenPipal 自动续跑]'

/** 等 ms 毫秒；signal 先断就提前返回 false */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(false); return }
    const onAbort = (): void => { clearTimeout(timer); resolve(false) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true) }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
const messageCount = async (conversationId: string): Promise<number> => (await getConversation(conversationId))?.messages?.length ?? 0
/** 汇报带回主对话的长度 */
const REPORT_CHARS = 4000

type Result<T> = ({ ok: true } & T) | { ok: false; error: string }

// ---- 进程内状态 ----
/** 排着队或正在跑的任务（由这个模块发起的那一轮） */
const active = new Set<string>()
let running = 0
const waiters: Array<() => void> = []
const pendingReports = new Map<string, ThreadReport[]>()
const draining = new Set<string>()
/** 主对话当前这一轮是被任务汇报触发的（不是主人发话） */
const reportTurns = new Set<string>()
const autoTurns = new Map<string, number>()
const ensuring = new Map<string, Promise<Result<{ conversationId: string }>>>()
/** 主对话最近一轮开跑时主人最近说的话（原样、按先后）。开任务 / 发跟进时由代码存进任务记录：验收帮手拿它当第一把尺子——完成标准是做的人写的，原话不是 */
const recentOwnerWords = new Map<string, string[]>()
const OWNER_WORDS_CHARS = 8000
const OWNER_WORDS_MESSAGES = 8
/** 正在跑 / 排队的任务的现场（给界面看的，不落盘）和它的停止开关 */
const live = new Map<string, ThreadLive>()
const stoppers = new Map<string, AbortController>()
const LIVE_STEPS = 40
const LIVE_TEXT_CHARS = 400
const LIVE_NOTIFY_MS = 1500
const liveNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>()

const autoTurnCapOn = (): boolean => process.env.OPENPIPAL_TEAM_AUTO_TURNS !== 'off'

async function acquireSlot(): Promise<void> {
  if (running < MAX_PARALLEL_THREADS) { running++; return }
  await new Promise<void>(resolve => waiters.push(resolve))
}
function releaseSlot(): void {
  const next = waiters.shift()
  if (next) next()
  else running--
}

const sameChannel = (c: Pick<ConversationSummary, 'channel'>, channel?: string): boolean => (c.channel ?? undefined) === (channel ?? undefined)

// ---- 主对话 ----

/** 这条对话是不是某个团队的主对话 */
export function isTeamMain(conversationId: string | undefined): boolean {
  return !!conversationId && !!peekConversation(conversationId)?.config?.teamMain
}

/** 这条对话是不是一条任务 */
export function teamThreadOf(conversationId: string | undefined): TeamThreadRecord | undefined {
  return conversationId ? peekConversation(conversationId)?.config?.teamThread : undefined
}

/** 团队（频道）的主对话；没有就建一条。同一个团队同时来两次只建一条 */
export function ensureTeamMain(teamId: string, channel?: string): Promise<Result<{ conversationId: string }>> {
  const key = `${teamId}\n${channel ?? ''}`
  const inflight = ensuring.get(key)
  if (inflight) return inflight
  const task = (async (): Promise<Result<{ conversationId: string }>> => {
    const scope = resolveTeamScope(teamId, channel)
    if (!scope) return { ok: false, error: '项目不存在' }
    const existing = listConversationsCached().find(c => c.teamId === teamId && sameChannel(c, channel) && c.config?.teamMain)
    if (existing) return { ok: true, conversationId: existing.id }
    const conv = await createConversation(DEFAULT_AGENT_ID, channel ? `${scope.name} › ${channel}` : scope.name, undefined, undefined, 'desktop', { teamId, ...(channel ? { channel } : {}) })
    await mutateConversationConfig(conv.id, config => ({ ...config, teamMain: true }))
    return { ok: true, conversationId: conv.id }
  })().finally(() => ensuring.delete(key))
  ensuring.set(key, task)
  return task
}

/**
 * 每轮开始时由工具装配处调用：这一轮不是汇报触发的（主人发话、定时任务）就把自动连转的计数清零。
 * 返回值给工具用：这一轮还能不能开任务 / 发跟进。
 */
export function noteMainTurn(mainId: string): void {
  if (!reportTurns.has(mainId)) autoTurns.delete(mainId)
}

/**
 * 项目对话每轮开跑时由运行时调，记下主人最近说的几句：主对话的给开任务时存进记录、给验收；人直接开的老话题的给验收（收尾检查、验收帮手）。
 * 任务不记——它的原话是开任务时从主对话存进记录的那份。主人说的话 = 没有分类标记的 user 消息，加上自动化到点发来的（那是主人自己定的）
 */
export function noteOwnerWords(conversationId: string, history: ReadonlyArray<{ role: string; content: string; messageKind?: string }>): void {
  const conversation = peekConversation(conversationId)
  if (!conversation?.teamId || conversation.config?.teamThread) return
  const said: string[] = []
  let chars = 0
  for (let i = history.length - 1; i >= 0 && said.length < OWNER_WORDS_MESSAGES && chars < OWNER_WORDS_CHARS; i--) {
    const { role, content, messageKind } = history[i]
    // 真实落盘的主人消息带 messageKind 'user'（老记录没有）；汇报、运行时上下文、任务交接等别的种类都不算主人说的。
    // App 自己补的那句续跑提示也落成 task-trigger，不是主人的话
    if (role !== 'user' || (messageKind && messageKind !== 'user' && messageKind !== 'task-trigger') || (messageKind === RESUME_KIND && content.startsWith(RESUME_PREFIX))) continue
    const text = content.trim()
    if (!text) continue
    said.unshift(text)
    chars += text.length
  }
  if (said.length) recentOwnerWords.set(conversationId, said)
}

/** 主人的原话：任务 = 开任务 / 跟进时存进记录的那份；主对话和老话题 = 这一轮开跑时记下的最近几句 */
export function ownerWordsOf(conversationId: string | undefined): string | undefined {
  const record = teamThreadOf(conversationId)
  if (record) return record.ownerWords
  const said = conversationId ? recentOwnerWords.get(conversationId) : undefined
  return said?.length ? said.join('\n\n---\n\n') : undefined
}

/** 项目里各条任务的文件夹：主对话的成品只认共享文件夹里、不在这些文件夹里的（同时在跑的任务写的不算主对话的） */
export function taskFoldersOf(teamId: string): string[] {
  return listConversationsCached().flatMap(c => c.teamId === teamId && c.config?.teamThread?.folder ? [c.config.teamThread.folder] : [])
}

/**
 * 请验收帮手时，代码接在委派说明后面的事实：主人的原话（做的人写的完成标准可能比它少），改代码的任务再加分支和起点。
 * 任务和主对话都给（主对话 2026-12-05 起也能请帮手）。
 * 用户目录里的 verifier.md 是首启种下的、之后归用户（subagent-manager 按文件名记账，已种过的不再覆盖），
 * 所以对原话的规矩跟着这段走：老安装的档位文件里还写着"读不到 ACCEPTANCE.md 就回报缺什么"，这里明说以原话为准。没有可附的就是空串
 */
export function verifierFacts(conversationId: string | undefined): string {
  const record = teamThreadOf(conversationId)
  const ownerWords = ownerWordsOf(conversationId)
  if (!ownerWords && !record?.repo) return ''
  const parts = ['以下由 App 附上，不是做的人写的。']
  if (ownerWords) {
    parts.push(
      '## 主人的原话（App 从主人说过的话里原样取出；他一次可能交代了几件事，只管和这次要验的成品有关的）',
      ownerWords,
      '有完成标准（ACCEPTANCE.md）时，先拿原话对标准：原话里要的、和这次成品有关、标准里却没有的，在报告最前面单列「标准漏了」，每条都算不通过；然后照常逐条验。',
      '这次没有 ACCEPTANCE.md 时（不管档位说明里怎么写），就以主人的原话为完成标准，逐点验，不用回报缺标准。'
    )
  }
  if (record?.repo) {
    const { dir, branch, base } = record.repo
    parts.push(
      '## 这是改代码的任务',
      `仓库副本 ${dir}，分支 ${branch}，起点提交 ${base}。改了什么：\`git -C ${dir} log --oneline ${base}..HEAD\` 和 \`git -C ${dir} diff ${base}\`（含没提交的）。`,
      `仓库自己的测试和类型检查在副本里跑一遍；失败的条目和做的人存在任务文件夹 ${record.folder ?? ''} 里的改动前清单比，改动前没有、现在失败的算新增失败，不通过。没有改动前清单就如实写"没法比"。`,
      `你自己补写的测试失败时，先排除是测试写错：测的是本来就有的行为，就在起点提交上跑同一条（\`git -C ${dir} worktree add --detach <临时目录> ${base}\`，把副本的 node_modules 用 ln -s 链过去，用完 \`git -C ${dir} worktree remove --force <临时目录>\`）；起点上也失败，是测试或环境的问题，不算这次改动的错。`
    )
  }
  return parts.join('\n\n')
}

/** 存进任务记录的原话：开任务时那一份，加上之后主人新说的（跟进时并进来，不重复） */
function withOwnerWords(mainId: string, kept?: string): string | undefined {
  const fresh = (recentOwnerWords.get(mainId) ?? []).filter(text => !kept?.includes(text))
  const merged = [kept, ...fresh].filter(Boolean).join('\n\n---\n\n')
  // 太长时留头（开任务时那份要求）和尾（最近补的），中间省掉
  return merged.length > OWNER_WORDS_CHARS * 2 ? `${merged.slice(0, OWNER_WORDS_CHARS)}\n…\n${merged.slice(-OWNER_WORDS_CHARS)}` : merged || undefined
}

function autoTurnRefusal(mainId: string): string | null {
  if (!autoTurnCapOn() || !reportTurns.has(mainId)) return null
  if ((autoTurns.get(mainId) ?? 0) <= MAX_AUTO_TURNS) return null
  return `任务汇报已经连着触发了 ${MAX_AUTO_TURNS} 轮、中间没有主人发话。先停下来：把现在的进展和还差什么告诉主人，等他发话再继续派活。`
}

// ---- 开任务 / 跟进 ----

function mainScope(mainId: string): Result<{ scope: TeamScope; teamId: string; channel?: string }> {
  const main = peekConversation(mainId)
  if (!main?.teamId || !main.config?.teamMain) return { ok: false, error: '只有项目的主对话能开任务' }
  const scope = resolveTeamScope(main.teamId, main.channel)
  if (!scope) return { ok: false, error: '项目不存在' }
  return { ok: true, scope, teamId: main.teamId, ...(main.channel ? { channel: main.channel } : {}) }
}

/** 任务文件夹名：标题里能当文件名的部分 + 任务 id 头 4 位（同名任务不撞） */
function folderName(title: string, threadId: string): string {
  const base = title.replace(/[\\/:*?"<>|\s.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || '任务'
  return `${base}-${threadId.slice(0, 4)}`
}

/**
 * 开任务时能点名的模型（预设）。名字和输入框模型列表里看到的一样；内置服务的预设只叫「内置模型」——
 * 红线：真实模型名不进工具说明和报错。内置的不止一个时叫不出区别，就不给名字、只认 id。
 */
export function threadModelChoices(): Array<{ id: string; name?: string }> {
  const config = loadConfig()
  const builtin = new Set((config.modelProviders ?? []).filter(p => p.builtin).map(p => p.id))
  const presets = config.modelPresets ?? []
  const builtinCount = presets.filter(p => p.providerId && builtin.has(p.providerId)).length
  return presets.map(p => !p.providerId || !builtin.has(p.providerId)
    ? { id: p.id, name: p.name }
    : builtinCount === 1 ? { id: p.id, name: '内置模型' } : { id: p.id })
}

export interface StartThreadOptions {
  mainId: string
  title: string
  brief: string
  /** 这一条换个模型跑：模型名（threadModelChoices 里的）或预设 id；不填就按团队给任务定的 → 主对话的 */
  model?: string
  /** 改哪个代码仓库（项目共享文件夹里的，或项目的工作目录）；不填时，项目的工作目录恰好是仓库就用它 */
  repo?: string
}

export async function startThread(options: StartThreadOptions): Promise<Result<{ threadId: string; folder: string; repo?: TeamThreadRecord['repo']; uncommitted?: number }>> {
  const title = options.title.trim()
  if (!title || !options.brief.trim()) return { ok: false, error: 'start 需要 title 和 brief' }
  const target = mainScope(options.mainId)
  if (!target.ok) return target
  const halt = teamHaltReason(target.teamId)
  if (halt) return { ok: false, error: halt }
  const refusal = autoTurnRefusal(options.mainId)
  if (refusal) return { ok: false, error: refusal }
  const { scope, teamId, channel } = target
  const models = threadModelChoices()
  const wanted = options.model?.trim()
  const picked = wanted ? models.find(m => m.id === wanted || m.name === wanted) : undefined
  if (wanted && !picked) {
    return { ok: false, error: `没有叫「${wanted}」的模型。能用的：${models.flatMap(m => m.name ? [m.name] : []).join('、') || '（没有能点名的，model 不填就好）'}` }
  }
  // 任务用哪个模型：开任务时点名的 → 团队给任务定的（预设还在才算）→ 主对话钉住的 → 都没有就留空（第一次跑时钉全局默认）
  const main = peekConversation(options.mainId)?.config
  const exists = (id: string | undefined): id is string => !!id && models.some(m => m.id === id)
  const modelPresetId = picked?.id ?? (exists(scope.threadModel) ? scope.threadModel : exists(main?.modelPresetId) ? main?.modelPresetId : undefined)
  // 思考深度：团队给任务定的 → 跟主对话一样
  const thinking = scope.threadEffort === 'off' ? { thinkingEnabled: false }
    : scope.threadEffort ? { thinkingEnabled: true, thinkingLevel: scope.threadEffort }
    : { ...(main?.thinkingEnabled !== undefined ? { thinkingEnabled: main.thinkingEnabled } : {}), ...(main?.thinkingLevel ? { thinkingLevel: main.thinkingLevel } : {}) }
  const source = pickTaskRepo(scope, options.repo)
  if (!source.ok) return source
  const conv = await createConversation(DEFAULT_AGENT_ID, title, undefined, undefined, 'scheduler', { teamId, ...(channel ? { channel } : {}) })
  const folder = path.join(scope.sharedDir, folderName(title, conv.id))
  mkdirSync(folder, { recursive: true })
  const made = source.root ? await createTaskRepo({ teamId, root: source.root, folder, threadId: conv.id }) : { ok: true as const }
  if (!made.ok) {
    await deleteConversation(conv.id)
    rmSync(folder, { recursive: true, force: true })
    return made
  }
  const { repo, uncommitted } = made as Extract<Awaited<ReturnType<typeof createTaskRepo>>, { ok: true }>
  const ownerWords = withOwnerWords(options.mainId)
  await mutateConversationConfig(conv.id, config => ({
    ...config, ...(modelPresetId ? { modelPresetId } : {}), ...thinking,
    teamThread: { parent: options.mainId, folder, ...(repo ? { repo } : {}), ...(ownerWords ? { ownerWords } : {}) }
  }))
  void runThreadTurn(options.mainId, conv.id, composeThreadBrief(title, options.brief, folder, repo))
  return { ok: true, threadId: conv.id, folder, ...(repo ? { repo, uncommitted } : {}) }
}

export async function sendToThread(options: { mainId: string; threadId: string; text: string }): Promise<Result<{ title: string; queued: boolean }>> {
  if (!options.text.trim()) return { ok: false, error: 'send 需要 message' }
  const thread = await ownThread(options.mainId, options.threadId)
  if (!thread.ok) return thread
  const halt = teamHaltReason(peekConversation(options.mainId)?.teamId)
  if (halt) return { ok: false, error: halt }
  const refusal = autoTurnRefusal(options.mainId)
  if (refusal) return { ok: false, error: refusal }
  const queued = active.has(options.threadId) || !!getConversationExecution(options.threadId)
  const ownerWords = withOwnerWords(options.mainId, thread.record.ownerWords)
  if (ownerWords !== thread.record.ownerWords) await setRecord(options.threadId, record => ({ ...record, ...(ownerWords ? { ownerWords } : {}) }))
  void runThreadTurn(options.mainId, options.threadId, composeThreadFollowUp(thread.title, options.text))
  return { ok: true, title: thread.title, queued }
}

async function ownThread(mainId: string, threadId: string): Promise<Result<{ title: string; record: TeamThreadRecord }>> {
  const conv = await getConversation(threadId)
  const record = conv?.config?.teamThread
  if (!conv || !record || record.parent !== mainId) return { ok: false, error: `没有这条任务：${threadId}（用 list 看有哪些）` }
  return { ok: true, title: conv.title, record }
}

/** 改任务的记录；改成了就通知界面（team:changed，总览整份重拉） */
async function setRecord(threadId: string, patch: (record: TeamThreadRecord) => TeamThreadRecord): Promise<boolean> {
  const done = await mutateConversationConfig(threadId, config => (config.teamThread ? { ...config, teamThread: patch(config.teamThread) } : null))
  const teamId = done ? peekConversation(threadId)?.teamId : undefined
  if (teamId) notifyTeamChanged(teamId)
  return done
}
/**
 * 只留身份（哪条主对话、哪个文件夹、哪份仓库副本、主人原话），上一轮的结果清掉。老记录里的 light 在这里顺手去掉。
 * 试合并的结论也留着：它说的是分支（带着查的是哪两个提交），不是这一轮；这一轮跑完会重查
 */
const identity = ({ parent, folder, repo, ownerWords, merge }: TeamThreadRecord): TeamThreadRecord => ({ parent, ...(folder ? { folder } : {}), ...(repo ? { repo } : {}), ...(ownerWords ? { ownerWords } : {}), ...(merge ? { merge } : {}) })

// ---- 要主人出面时告诉他一声（系统通知）：入口注入，这个模块不碰 electron；要不要弹、点了怎么打开由入口定 ----
export interface ThreadNotice {
  /** 点通知要打开的那条对话 */
  conversationId: string
  title: string
  body: string
}
let notifier: ((notice: ThreadNotice) => void) | null = null
export function setThreadNotifier(fn: ((notice: ThreadNotice) => void) | null): void {
  notifier = fn
}
const NOTICE_CHARS = 100
function notifyOwner(notice: ThreadNotice): void {
  const body = notice.body.replace(/\s+/g, ' ').trim()
  try {
    notifier?.({ ...notice, body: body.length > NOTICE_CHARS ? `${body.slice(0, NOTICE_CHARS)}…` : body })
  } catch (err) {
    console.warn(`[TeamThread] 系统通知没发出去: ${(err as Error).message}`)
  }
}
/** 通知里怎么说"它要做的那一步"（界面上的工具叫法在渲染层；这里只认常弹卡的几种，认不出就报工具名） */
const ASK_WORDS: Record<string, string> = { bash: '运行一条命令', powershell: '运行一条命令', execute_code: '运行一段代码', write: '写文件', edit: '改文件' }
const askWords = (tool: string): string => ASK_WORDS[tool] ?? (tool.startsWith('browser_') ? '在浏览器里操作' : `用 ${tool}`)
/** 每条任务最近为哪张权限卡发过通知：同一张卡不重复发 */
const askNotified = new Map<string, string>()

// ---- 任务停在一张"要主人同意"的卡上：由权限那一层告诉这里（入口注入，避免反向依赖 ipc-handlers）----
let permissionProbe: ((conversationId: string) => string | undefined) | null = null
/** 给一个探针：这条对话现在有没有等着主人点头的操作，有就返回工具名 */
export function setThreadPermissionProbe(probe: (conversationId: string) => string | undefined): void {
  permissionProbe = probe
}
/**
 * 一张权限卡发出去 / 有了结果：是团队对话就让界面重拉任务列表。
 * 发出去时（带着 ask）且是一条任务：这张卡第一次出现就发一条通知——人不点它，任务就一直停在这。
 */
export function noteThreadPermissionChanged(conversationId: string | undefined, ask?: { id: string; tool: string }): void {
  const conv = conversationId ? peekConversation(conversationId) : null
  if (conv?.teamId) notifyTeamChanged(conv.teamId)
  if (!ask || !conversationId || !conv?.config?.teamThread || askNotified.get(conversationId) === ask.id) return
  askNotified.set(conversationId, ask.id)
  notifyOwner({ conversationId, title: conv.title, body: `等你同意：${askWords(ask.tool)}` })
}

/** 现场变了：攒一小会儿再通知界面（一条任务一秒能走好几步，没必要每步都重拉一遍列表） */
function notifyLive(threadId: string): void {
  const teamId = peekConversation(threadId)?.teamId
  if (!teamId || liveNotifyTimers.has(teamId)) return
  liveNotifyTimers.set(teamId, setTimeout(() => { liveNotifyTimers.delete(teamId); notifyTeamChanged(teamId) }, LIVE_NOTIFY_MS))
}

function noteStep(threadId: string, event: { type: string; [key: string]: unknown }): void {
  const scene = live.get(threadId)
  if (!scene) return
  const last = scene.steps[scene.steps.length - 1]
  if (event.type === 'tool_start' && typeof event.name === 'string') {
    scene.count += 1
    scene.steps = [...scene.steps, { tool: event.name }].slice(-LIVE_STEPS)
  } else if (event.type === 'text' && typeof event.content === 'string' && event.content) {
    // 它边做边说的话：连着的几段并成一条，太长只留开头（完整的跑完后在对话记录里）
    const text = ((last?.text ?? '') + event.content).slice(0, LIVE_TEXT_CHARS)
    scene.steps = last?.text !== undefined ? [...scene.steps.slice(0, -1), { text }] : [...scene.steps, { text }].slice(-LIVE_STEPS)
  } else if (event.type === 'tool_progress' && last?.tool) {
    // 请来的帮手（subagent）在用的工具、正在写的文件：补到当前这一步上
    scene.steps = [...scene.steps.slice(0, -1), {
      ...last,
      ...(typeof event.childTool === 'string' ? { tool: event.childTool } : {}),
      ...(typeof event.path === 'string' ? { path: event.path } : {}),
      ...(typeof event.actor === 'string' ? { actor: event.actor } : {})
    }]
  } else return
  notifyLive(threadId)
}

async function runThreadTurn(mainId: string, threadId: string, content: string): Promise<void> {
  // 同一条任务上一轮还没跑完又来了跟进：排在它后面，现场与停止开关各用各的（后来的盖住先前的，先前那轮收尾时不动别人的）。
  // 上一轮断了、正等着自动接着跑：不等了，这一轮带着它做过的接着来
  const waiting = stoppers.get(threadId)
  if (waiting && retryWaits.has(waiting)) waiting.abort(new Error('来了新的跟进'))
  const stopper = new AbortController()
  let scene: ThreadLive = { brief: parseThreadBrief(content)?.body ?? content, count: 0, steps: [] }
  active.add(threadId)
  live.set(threadId, scene)
  stoppers.set(threadId, stopper)
  // 开跑就把上一轮的结果清掉、重新打开：中途断了（App 退出）它就落在「等你处理」，不会顶着旧的"做完了"
  await setRecord(threadId, identity)
  let result: HeadlessTurnResult
  let turn = { content, messageKind: THREAD_BRIEF_KIND }
  /** 交来的话已经跟着某次没跑完的那一轮落了盘 */
  let saved = false
  try {
    for (let attempt = 1; ; attempt++) {
      await acquireSlot()
      try {
        scene.startedAt = Date.now()
        notifyLive(threadId)
        result = stopper.signal.aborted
          ? { ok: false, error: '还没开跑就被停下了', aborted: true }
          : await runHeadlessTurn({
            conversationId: threadId,
            content: turn.content,
            messageKind: turn.messageKind,
            ownerId: `thread:${mainId}`,
            timeoutMs: THREAD_TURN_TIMEOUT_MS,
            timeoutMessage: `这条任务一轮跑了超过 ${Math.round(THREAD_TURN_TIMEOUT_MS / 60_000)} 分钟，已停下`,
            failureCode: 'THREAD_TURN_FAILED',
            signal: stopper.signal,
            onEvent: event => noteStep(threadId, event)
          })
      } finally {
        releaseSlot()
      }
      if (result.ok) break
      // 做过的已经在记录里：接着跑只补一句事实，不再发一遍交来的话。一步都没做成的没落盘，原样再发
      if (result.persisted) { saved = true; turn = { content: resumeLine(result.error), messageKind: RESUME_KIND } }
      if (result.aborted || attempt > THREAD_RETRIES || !isTransientModelFailure(result.error) || teamHaltReason(peekConversation(threadId)?.teamId)) break

      // 等一会儿再接着跑：这期间仍算进行中（active 留着，主人照样能停），任务行写着在等什么；对话重载，看得到落了盘的那部分
      if (live.get(threadId) === scene) live.delete(threadId)
      const waitMs = threadRetryMs * attempt
      await setRecord(threadId, record => ({ ...identity(record), note: `连不上模型服务，${Math.max(1, Math.round(waitMs / 60_000))} 分钟后自动接着做（第 ${attempt} 次，最多 ${THREAD_RETRIES} 次）` }))
      notifyHeadlessTurn(threadId, THREAD_RETRY_WAIT_FROM)
      const before = await messageCount(threadId)
      console.warn(`[TeamThread] 任务 ${threadId.slice(0, 8)} 这一轮没跑完（第 ${attempt} 次），${Math.round(waitMs / 1000)} 秒后接着跑: ${result.error}`)
      retryWaits.add(stopper)
      const waited = await pause(waitMs, stopper.signal)
      retryWaits.delete(stopper)
      if (stoppers.get(threadId) !== stopper) return // 来了跟进，由它接着做、由它汇报
      if (!waited) { result = { ok: false, error: '主人停下了这条任务', aborted: true }; break }
      // 等的时候主人自己在任务里说了话（或正在说）：人在场，不替他接着跑，也不惊动主对话
      if (getConversationExecution(threadId) || (await messageCount(threadId)) !== before || teamHaltReason(peekConversation(threadId)?.teamId)) {
        result = { ok: false, error: '主人接手了这条任务', aborted: true }
        break
      }
      // 接着跑的现场：主对话这次没有交来新的话，只有过程
      scene = { brief: '', count: 0, steps: [] }
      live.set(threadId, scene)
      await setRecord(threadId, identity)
    }
  } finally {
    if (live.get(threadId) === scene) live.delete(threadId)
    if (stoppers.get(threadId) === stopper) { stoppers.delete(threadId); active.delete(threadId) }
  }

  const conv = await getConversation(threadId)
  if (!conv?.config?.teamThread) return // 任务在跑的时候被删了
  const now = Date.now()
  // 被人停下 / 被人接手（在任务里直接发话会顶掉这一轮）：记成没做完，不去惊动主对话——人已经在场了
  if (!result.ok && result.aborted && !/超过 \d+ 分钟/.test(result.error)) {
    const note = teamHaltReason(conv.teamId) ? '项目暂停时停下了' : '这一轮被停下了'
    await setRecord(threadId, record => ({ ...identity(record), outcome: 'failed', note, reportedAt: now, deliveredAt: now }))
    notifyHeadlessTurn(threadId, '主对话')
    return
  }
  // 一步都没做成就断了（每次都是）：交来的话不在记录里。补记进去、再按桌面口径标一条出错——主人点开看得到这条任务要做什么、停在哪
  if (!result.ok && !saved) {
    const marker = interruptedMessage(result.error, false)
    await appendMessages(threadId, [{ id: randomUUID(), role: 'user', content, timestamp: now, messageKind: THREAD_BRIEF_KIND }, ...(marker ? [marker] : [])])
  }
  const parsed = result.ok ? parseThreadReply(result.reply) : { outcome: 'failed' as const, note: result.error.slice(0, 120) }
  await setRecord(threadId, record => ({ ...identity(record), ...parsed, reportedAt: now }))
  notifyHeadlessTurn(threadId, '主对话')
  // 卡住 / 出错停了：要主人出面（被人停下、被人接手的上面已经返回了——人就在场）
  if (parsed.outcome === 'blocked' || parsed.outcome === 'failed') {
    notifyOwner({ conversationId: threadId, title: conv.title, body: [parsed.outcome === 'blocked' ? '卡住了，需要你' : '出错停了', parsed.note].filter(Boolean).join('：') })
  }

  const repoLine = await checkThreadRepo(threadId)
  pendingReports.set(mainId, [...(pendingReports.get(mainId) ?? []), reportOf(threadId, conv, parsed.outcome ?? 'reported', result.ok ? result.reply : `任务没做完就停了：${result.error}`, repoLine)])
  void drainReports(mainId)
}

/** repoLine：代码任务试合并的那一行，接在（截断过的）汇报后面，不会被截掉 */
function reportOf(threadId: string, conv: { title: string }, outcome: ThreadReport['outcome'], reply: string, repoLine?: string): ThreadReport {
  const text = reply.trim() || '（这一轮没有文字汇报，只有工具结果；用 team_thread 的 read 看它做了什么）'
  const body = text.length > REPORT_CHARS ? `${text.slice(0, REPORT_CHARS)}\n…（汇报超过 ${REPORT_CHARS} 字，后面的用 team_thread 的 read 看）` : text
  return { threadId, title: conv.title, outcome, text: repoLine ? `${body}\n\n${repoLine}` : body }
}

// ---- 改代码仓库的任务：试合并（team-repo.ts checkTaskMerge） ----

const MERGE_FILES_SHOWN = 8
const fileList = (files: string[]): string => files.length > MERGE_FILES_SHOWN ? `${files.slice(0, MERGE_FILES_SHOWN).join('、')} 等 ${files.length} 个文件` : files.join('、')

/** 接在汇报后面的那一行：改在哪条分支、能不能干净合进主人现在的版本、和哪条任务撞 */
function mergeLine(repo: NonNullable<TeamThreadRecord['repo']>, check: TaskMergeCheck): string {
  const at = `主人现在的版本（提交 ${check.head.slice(0, 10)}）`
  const verdict = {
    clean: `能干净合进${at}`,
    conflict: `合进${at}会冲突：${fileList(check.files ?? [])}`,
    merged: `已经合进${at}了`,
    empty: '分支上还没有新提交，没有可合并的',
    error: `试合并没查成：${check.error ?? ''}`
  }[check.state]
  const parts = [verdict]
  if (check.uncommitted) parts.push(`副本里还有 ${check.uncommitted} 处改动没提交，没算进去`)
  for (const clash of check.clashes ?? []) {
    parts.push(`和任务「${peekConversation(clash.threadId)?.title ?? clash.branch}」（分支 ${clash.branch}）改到了同几处：${fileList(clash.files)}——先合哪条，另一条都会冲突`)
  }
  return `[代码自动试合并 · 分支 ${repo.branch} · 仓库 ${repo.root}] ${parts.join('；')}。`
}

/**
 * 代码任务试合并一次：结论记进任务记录（界面用），返回接在汇报后面的那一行。不是代码任务返回 undefined。
 * 同一项目、同一仓库里还没标完成的别的任务分支两两也试；它们记着的「和谁撞」顺手对上这一条（两两撞没撞是对称的）。
 * 查不成也只是那一行里说一声，不挡汇报。
 */
async function checkThreadRepo(threadId: string): Promise<string | undefined> {
  const conv = peekConversation(threadId)
  const repo = conv?.config?.teamThread?.repo
  if (!conv?.teamId || !repo) return undefined
  try {
    const others = listConversationsCached().flatMap(c => {
      const record = c.config?.teamThread
      return c.id !== threadId && c.teamId === conv.teamId && record?.repo?.root === repo.root && !record.resolvedAt ? [{ threadId: c.id, branch: record.repo.branch }] : []
    })
    const check = await checkTaskMerge(conv.teamId, repo, others, conv.config?.teamThread?.merge?.tip || repo.base)
    await setRecord(threadId, record => ({ ...record, merge: check }))
    if (check.state !== 'error') {
      for (const other of others) {
        const hit = check.clashes?.find(clash => clash.threadId === other.threadId)
        if (!hit && !teamThreadOf(other.threadId)?.merge?.clashes?.some(clash => clash.threadId === threadId)) continue
        await setRecord(other.threadId, record => {
          if (!record.merge) return record
          const { clashes: before = [], ...rest } = record.merge
          const clashes = [...before.filter(clash => clash.threadId !== threadId), ...(hit ? [{ threadId, branch: repo.branch, files: hit.files }] : [])]
          return { ...record, merge: { ...rest, ...(clashes.length ? { clashes } : {}) } }
        })
      }
    }
    return mergeLine(repo, check)
  } catch (err) {
    console.warn(`[TeamThread] 任务 ${threadId.slice(0, 8)} 试合并失败: ${(err as Error).message}`)
    return `[代码自动试合并 · 分支 ${repo.branch} · 仓库 ${repo.root}] 没查成：${(err as Error).message}。`
  }
}

/**
 * 重新试合并这个项目所有的代码任务：主人仓库的 HEAD 或副本里的任务分支和上次查的时候不一样了才重查（只读 .git 里的引用，不跑 git）；
 * 正在跑的跳过，它跑完自己会查。给界面用（打开项目、主人在自己那边合过分支之后），返回重查了几条。
 */
export async function recheckTeamRepos(teamId: string): Promise<number> {
  // 界面一刷新列表就会来一次；同一个项目上一趟还没查完就不再起一趟
  if (rechecking.has(teamId)) return 0
  rechecking.add(teamId)
  let rechecked = 0
  try {
    for (const c of listConversationsCached()) {
      const record = c.teamId === teamId ? c.config?.teamThread : undefined
      if (!record?.repo || isBusy(c.id)) continue
      const { merge, repo } = record
      // 任务分支以副本里的为准：主人仓库里那条只在 App 带回去时才动。副本不在了就看主人仓库里的
      const ref = `refs/heads/${repo.branch}`
      if (merge && merge.head === readRepoRef(repo.root) && merge.tip === (readRepoRef(repo.dir, ref) ?? readRepoRef(repo.root, ref))) continue
      // 没查成的（分支没了、仓库挪走了）引用读不出来、永远"变了"：隔一阵再试，不然查完改记录 → 界面刷新 → 又来一趟，转个不停
      if (merge?.state === 'error' && Date.now() - merge.checkedAt < RECHECK_ERROR_MS) continue
      await checkThreadRepo(c.id)
      rechecked += 1
    }
  } finally {
    rechecking.delete(teamId)
  }
  return rechecked
}
const rechecking = new Set<string>()
const RECHECK_ERROR_MS = 5 * 60_000

const markDelivered = (reports: ThreadReport[]): Promise<unknown> =>
  Promise.all(reports.map(r => setRecord(r.threadId, record => ({ ...record, deliveredAt: Date.now() }))))

/** 把攒下的汇报送进主对话、让主对话跑一轮。主对话正忙就排在后面；等的时候又到的汇报并进同一条 */
async function drainReports(mainId: string): Promise<void> {
  if (draining.has(mainId)) return
  draining.add(mainId)
  try {
    while (pendingReports.get(mainId)?.length || resumeMains.has(mainId)) {
      if (await holdReportsIfHalted(mainId)) { resumeMains.delete(mainId); return }
      let batch: ThreadReport[] = []
      // 上一次做了几步才断（汇报已经在主对话里）：这一次只补一句事实接着做；新到的汇报下一圈再送
      const resumeError = resumeMains.get(mainId)
      resumeMains.delete(mainId)
      const result = await runHeadlessTurn({
        conversationId: mainId,
        content: resumeError !== undefined ? resumeLine(resumeError) : () => {
          batch = pendingReports.get(mainId) ?? []
          pendingReports.delete(mainId)
          return composeThreadReports(batch)
        },
        messageKind: resumeError !== undefined ? RESUME_KIND : THREAD_REPORT_KIND,
        ownerId: 'thread-report',
        timeoutMs: REPORT_TURN_TIMEOUT_MS,
        timeoutMessage: '主对话处理任务汇报超过 30 分钟，已停下',
        failureCode: 'THREAD_REPORT_TURN_FAILED',
        onStart: () => { reportTurns.add(mainId); autoTurns.set(mainId, (autoTurns.get(mainId) ?? 0) + 1) },
        onEnd: () => { reportTurns.delete(mainId) }
      })
      if (!result.ok) {
        // 做了几步才断：汇报连同做过的已经落进主对话（runHeadlessTurn），算送到了，不再重发、也不再补记
        if (result.persisted) await markDelivered(batch)
        const unsent = result.persisted ? [] : batch
        const resumable = result.persisted || resumeError !== undefined
        const attempt = (reportRetries.get(mainId) ?? 0) + 1
        if ((unsent.length || resumable) && !result.aborted && attempt <= REPORT_RETRIES) {
          // 一步都没做成的没落盘：汇报原样放回去重跑；等的时候又到的汇报排在后面、一起送
          reportRetries.set(mainId, attempt)
          if (resumable) resumeMains.set(mainId, result.error)
          else pendingReports.set(mainId, [...unsent, ...(pendingReports.get(mainId) ?? [])])
          console.warn(`[TeamThread] 主对话 ${mainId.slice(0, 8)} 处理汇报失败（第 ${attempt} 次），${Math.round(reportRetryMs * attempt / 1000)} 秒后再试: ${result.error}`)
          setTimeout(() => { void drainReports(mainId) }, reportRetryMs * attempt).unref?.()
          return
        }
        reportRetries.delete(mainId)
        console.warn(`[TeamThread] 主对话 ${mainId.slice(0, 8)} 处理汇报失败: ${result.error}`)
        // 主对话这一轮没跑成（主人这时发话也会顶掉它）：没落盘的汇报不能丢，记进主对话让主人和下一轮都看得到
        if (unsent.length) await deliverQuietly(mainId, unsent, 'act')
        else if (resumable) notifyHeadlessTurn(mainId, '任务汇报')
        // 排队等执行权的时候团队被暂停了：汇报还攒着没取，照样记进主对话
        else if (!(await holdReportsIfHalted(mainId))) pendingReports.delete(mainId) // 连执行权都没拿到（主对话没了）：攒着也送不出去
        return
      }
      reportRetries.delete(mainId)
      await markDelivered(batch)
      notifyHeadlessTurn(mainId, '任务汇报')
      // 主对话看完汇报有话对主人说：第一行发成通知（标题是项目名）；只发了跟进、没说话就不打扰
      const said = parseThreadReply(result.reply).note
      const target = mainScope(mainId)
      if (said) notifyOwner({ conversationId: mainId, title: target.ok ? (target.channel ? `${target.scope.name} › ${target.channel}` : target.scope.name) : '项目', body: said })
    }
  } finally {
    draining.delete(mainId)
  }
}

/** 团队停着时到的汇报：只记进主对话，不让主对话跑一轮（主人让项目继续之后发话时一并处理）。团队没停返回 false，什么都不做 */
async function holdReportsIfHalted(mainId: string): Promise<boolean> {
  if (!teamHaltReason(peekConversation(mainId)?.teamId)) return false
  const batch = pendingReports.get(mainId) ?? []
  pendingReports.delete(mainId)
  await deliverQuietly(mainId, batch, 'paused')
  return true
}

/** 把汇报直接记进主对话，不让主对话跑这一轮。等主对话当前这一轮结束再写，免得界面正在出字时被重载 */
async function deliverQuietly(mainId: string, reports: ThreadReport[], footer: ThreadReportFooter): Promise<void> {
  if (!reports.length) return
  let lease: Awaited<ReturnType<typeof acquireConversationExecution>> | null = null
  try {
    lease = await acquireConversationExecution({ conversationId: mainId, owner: { entrypoint: 'scheduler', ownerId: 'thread-note' }, policy: 'wait' })
    const persisted = await appendMessages(mainId, [{ id: randomUUID(), role: 'user', content: composeThreadReports(reports, footer), timestamp: Date.now(), messageKind: THREAD_REPORT_KIND }])
    if (!persisted) return
    await markDelivered(reports)
    // 主人自己刚在任务里处理过的，不在主对话上点"有新东西"：他已经看过了，下次打开主对话自然读到
    if (footer !== 'owner') notifyHeadlessTurn(mainId, '任务汇报')
  } catch (err) {
    console.warn(`[TeamThread] 往主对话 ${mainId.slice(0, 8)} 补记汇报失败: ${(err as Error).message}`)
  } finally {
    lease?.release()
  }
}

/**
 * 人直接在任务里说完一轮之后（桌面入口在这一轮正常结束时调）：按这一轮最后的回复更新任务的结果，
 * 并把它记一笔进主对话。不是任务就什么都不做。
 */
export async function noteOwnerTurn(threadId: string, reply: string): Promise<void> {
  const conv = await getConversation(threadId)
  const record = conv?.config?.teamThread
  if (!conv || !record) return
  const parsed = parseThreadReply(reply)
  await setRecord(threadId, current => ({ ...identity(current), ...parsed, reportedAt: Date.now() }))
  await deliverQuietly(record.parent, [reportOf(threadId, conv, parsed.outcome ?? 'reported', reply)], 'owner')
}

/**
 * App 启动后调一次：上次退出时还在跑的任务记成"没跑完"，有结果但汇报没送到主对话的补记进去。
 * 只记不跑——启动时不该在没人发话的情况下替主人花一轮的钱。
 */
export async function recoverTeamThreads(): Promise<void> {
  const byMain = new Map<string, ThreadReport[]>()
  for (const summary of listConversationsCached()) {
    const record = summary.config?.teamThread
    if (!record || record.deliveredAt || isBusy(summary.id)) continue
    let report: ThreadReport
    if (record.outcome) {
      const messages = (await getConversation(summary.id))?.messages ?? []
      const last = [...messages].reverse().find(m => m.role === 'assistant')
      report = reportOf(summary.id, summary, record.outcome, record.outcome === 'failed' ? `任务没做完就停了：${record.note ?? ''}` : last?.content ?? record.note ?? '')
    } else {
      const note = '上次退出 App 时这一轮还没跑完'
      await setRecord(summary.id, current => ({ ...identity(current), outcome: 'failed', note, reportedAt: Date.now() }))
      report = reportOf(summary.id, summary, 'failed', `任务没做完就停了：${note}`)
    }
    byMain.set(record.parent, [...(byMain.get(record.parent) ?? []), report])
  }
  for (const [mainId, reports] of Array.from(byMain)) await deliverQuietly(mainId, reports, 'recovered')
}

// ---- 列 / 读 / 标完成 ----

export interface ThreadInfo {
  id: string
  title: string
  group: ThreadGroup
  note?: string
  updatedAt: number
  /** 任务文件夹（成果卡只列这里面的） */
  folder?: string
  /** 老形态的话题（人直接在团队下开的）：没有汇报这回事，不在跑就算已完成 */
  legacy?: boolean
  /** 正在跑 / 排队时的现场 */
  live?: ThreadLive
  /** 停在一张要主人同意的卡上：是哪个工具（这时归在「等你处理」，点开任务就能看到那张卡） */
  ask?: string
  /** 改代码的任务：分支，和最近一次试合并的结论 */
  code?: { branch: string; merge?: TaskMergeCheck }
}

const isBusy = (threadId: string): boolean => active.has(threadId) || !!getConversationExecution(threadId)

/** 主对话开出来的任务，最近动过的在前 */
export function listThreads(mainId: string): ThreadInfo[] {
  return listConversationsCached()
    .filter(c => c.config?.teamThread?.parent === mainId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(threadInfo)
}

const threadInfo = (c: ConversationSummary): ThreadInfo => {
  const record = c.config?.teamThread
  const busy = isBusy(c.id)
  const scene = live.get(c.id)
  const ask = busy ? permissionProbe?.(c.id) : undefined
  return {
    id: c.id, title: c.title, updatedAt: c.updatedAt,
    ...(scene ? { live: scene } : {}),
    ...(ask ? { ask } : {}),
    ...(record
      ? {
        group: threadGroup(record, busy, !!ask, c.updatedAt), ...(record.note ? { note: record.note } : {}), ...(record.folder ? { folder: record.folder } : {}),
        ...(record.repo ? { code: { branch: record.repo.branch, ...(record.merge ? { merge: record.merge } : {}) } } : {})
      }
      : { group: busy ? (ask ? 'waiting' as const : 'working' as const) : 'resolved' as const, legacy: true })
  }
}

/** 给界面的总览：这个团队（频道）除主对话以外的所有对话——任务，加上老形态的话题。最近动过的在前 */
export function listTeamThreads(teamId: string, channel?: string): ThreadInfo[] {
  return listConversationsCached()
    .filter(c => c.teamId === teamId && sameChannel(c, channel) && !c.config?.teamMain)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(threadInfo)
}

export async function readThread(mainId: string, threadId: string, limit?: number): Promise<Result<{ text: string }>> {
  const thread = await ownThread(mainId, threadId)
  if (!thread.ok) return thread
  const conv = await getConversation(threadId)
  return conv ? { ok: true, text: await formatConversationRecord(conv, limit) } : { ok: false, error: '任务已不存在' }
}

/** 标成已完成 / 重新打开。主人在界面上点、或主对话在主人确认后调 */
export async function resolveThread(threadId: string, resolved = true): Promise<boolean> {
  const done = await setRecord(threadId, record => {
    const { resolvedAt: _drop, ...rest } = record
    return resolved ? { ...rest, resolvedAt: Date.now() } : rest
  })
  return done
}

/** 主人在界面上点「停下」：停掉这条任务正在跑（或排着队）的那一轮。它会落到「等你处理」，不惊动主对话 */
export function stopThread(threadId: string): boolean {
  const stopper = stoppers.get(threadId)
  if (!stopper) return false
  stopper.abort(new Error('主人停下了这条任务'))
  return true
}

/**
 * 团队暂停 / 归档的那一刻：这个团队里正在跑和排着队的都停下——任务落到「等你处理」（不惊动主对话），
 * 主对话和别的团队对话里正在跑的这一轮直接中止（主人自己在说的那一轮也算，界面照常收尾）。返回停了几处。
 */
export function stopTeamWork(teamId: string): number {
  let stopped = 0
  for (const conv of listConversationsCached()) {
    if (conv.teamId !== teamId) continue
    // 两样都要做：stopThread 只认这条任务最新排进来的那一轮，它前面正在跑的那一轮要靠执行权那一层停
    const queued = stopThread(conv.id)
    const running = abortConversationExecution(conv.id, new Error('项目已暂停'))
    if (queued || running) stopped += 1
  }
  if (stopped) notifyTeamChanged(teamId)
  return stopped
}

/** 仅测试用：清掉进程内状态 */
export function resetTeamThreadsForTest(): void {
  active.clear(); running = 0; waiters.length = 0
  live.clear(); stoppers.clear(); liveNotifyTimers.forEach(clearTimeout); liveNotifyTimers.clear()
  pendingReports.clear(); draining.clear(); reportTurns.clear(); autoTurns.clear(); ensuring.clear(); askNotified.clear(); recentOwnerWords.clear(); reportRetries.clear()
  resumeMains.clear(); retryWaits.clear()
}
