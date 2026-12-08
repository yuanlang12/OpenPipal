/**
 * 用量落盘 —— 把 [Usage] / [Usage:turn] 从 console 引到 ~/.openpipal/usage.jsonl。
 *
 * 为什么要落盘（永久架构，不是拐杖）：多轮对话的成本是 N² 形状——一次"对话轮"里
 * 每个工具调用都是一次完整重发，长会话累计重发能到内容量的几百倍。这笔账唯一的
 * 减法是前缀缓存，而缓存命中率**不可推断、只能实测**（网关是否做隐式缓存、TTL 多长、
 * 前缀有没有被哪次改写打断，都不写在任何文档里）。没有这份记录，"工具轨迹预算该不该
 * 是 8000"这类问题只能靠猜。
 *
 * 纪律：只观测不改行为；写失败一律吞掉（用量记录不值得影响一次真实对话）；
 * 单文件封顶滚一代，不做索引不做查询——分析交给 jq/脚本，此处只负责如实记账。
 */
import { appendFile, readFile, stat, rename } from 'fs/promises'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { getDataRoot } from './data-root'

const OPENPIPAL_DIR = getDataRoot()
const USAGE_LOG_PATH = join(OPENPIPAL_DIR, 'usage.jsonl')
/** 单文件上限：超了滚一代（usage.jsonl.1），只留两代——用量记录的价值在近期，不做归档 */
const MAX_BYTES = 8 * 1024 * 1024

export interface UsageCallRecord {
  kind: 'call'
  /** 会话 id 前 8 位，与 [Usage] 日志同口径 */
  conv: string
  model: string
  /** 本轮内第几次 LLM 调用（agentic 一轮会有多次） */
  seq: number
  /** 未命中缓存的新增 input */
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** 真实 prompt tokens = input + cacheRead + cacheWrite */
  prompt: number
  /** 缓存命中率 % */
  hit: number
  /** 本次载荷里工具轨迹占了多少 token（估算，回答"8000 预算配得对不对"） */
  trailTok: number
  /** 进入载荷的 tool 消息条数 */
  trailMsgs: number
  /** 进入载荷的历史消息总条数 */
  histMsgs: number
  /** 本轮是否触发了保近压远 */
  compacted: boolean
  /** 本次调用实报成本（服务商有定价数据时>0，未知为 0）——用量卡"今日"分区用 */
  cost?: number
  /**
   * 这次调用是交接出去的成员 / 子代理发的：它的名字。以前成员的用量只跟着工具结果走（界面卡片上有、这份流水里没有），
   * 今日用量卡和评测花费都按 call 行算，成员花的钱就漏在外面；无人值守的任务里连卡片上那份也不落盘。
   */
  actor?: string
}

/**
 * 收尾判定器（/goal 与团队验收卡关）的一次调用。照样记成 call 行——今日用量卡和评测花费按 call 行算，
 * 判定器花的钱得在里面；purpose 把它和对话本身的调用分开。不记 prompt 原文，只记结论、理由和用时。
 */
export interface UsageJudgeRecord {
  kind: 'call'
  purpose: 'judge'
  /** 哪道闸：goal = 主人设的 /goal；acceptance = 团队话题的交付卡关 */
  gate: 'goal' | 'acceptance'
  conv: string
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  prompt: number
  hit: number
  cost: number
  /** ok = 判完成；blocked = 打回；fallback = 判定器自己出错 / 答不出，按放过处理 */
  verdict: 'ok' | 'blocked' | 'fallback'
  reason: string
  durationMs: number
}

export interface UsageTurnRecord {
  kind: 'turn'
  conv: string
  model: string
  calls: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  hit: number
}

export type RuntimeTurnPhase =
  | 'started'
  | 'stream_fn_called'
  | 'stream_opened'
  | 'first_stream_next'
  | 'first_model_event'
  | 'stream_retry'
  | 'external_abort'
  | 'watchdog'
  | 'settled'

/**
 * 运行时一轮执行的最小可归因轨迹。
 *
 * 不记录 prompt、响应正文、凭据或底层异常，以便在真实供应商静默时仍能区分：
 * 本地流函数是否已被调用、是否收到过模型事件、是外部取消还是看门狗中断、以及最终如何结束。
 * `stream_*` 仅代表客户端本地边界，不能证明服务商已收到 HTTP 请求。
 */
export interface RuntimeTurnRecord {
  kind: 'runtime_turn'
  runtime: 'legacy' | 'pi-core'
  conv: string
  model: string
  source: string
  sequence: number
  phase: RuntimeTurnPhase
  elapsedMs: number
  firstModelEvent: boolean
  /** 同一 OpenPipal turn 内第几个 Provider StreamFn 尝试；仅 stream_* 阶段存在。 */
  streamAttempt?: number
  outcome?: 'completed' | 'provider_error' | 'agent_aborted' | 'external_abort' | 'watchdog' | 'event_mapping_failed' | 'lifecycle_abort' | 'failed_before_assistant'
}

let _dirChecked = false
/** 进程内的文件大小水位：行长已知，没必要每次 append 前都 stat 一次磁盘
 *  （一轮 agentic 能有十来次调用，全生命周期是几千次可省的 syscall）。
 *  -1 = 尚未播种，首次写入时 stat 一次拿到起点，之后纯内存累加。 */
let _bytes = -1

/** 满了就滚一代。失败不影响记账——大不了这一代长一点 */
async function rotate(): Promise<void> {
  try {
    await rename(USAGE_LOG_PATH, USAGE_LOG_PATH + '.1')
    _bytes = 0
  } catch { /* 改名失败就继续往原文件写 */ }
}

async function writeLine(line: string): Promise<void> {
  if (_bytes < 0) {
    _bytes = await stat(USAGE_LOG_PATH).then(s => s.size).catch(() => 0)
  }
  if (_bytes >= MAX_BYTES) await rotate()
  await appendFile(USAGE_LOG_PATH, line, 'utf-8')
  _bytes += Buffer.byteLength(line)
}

/** 追加一条用量记录（fire-and-forget，绝不 throw、绝不阻塞对话） */
export function appendUsageRecord(record: UsageCallRecord | UsageJudgeRecord | UsageTurnRecord | RuntimeTurnRecord): void {
  if (!_dirChecked) {
    try { mkdirSync(OPENPIPAL_DIR, { recursive: true }) } catch { /* 忽略 */ }
    _dirChecked = true
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n'
  void writeLine(line).catch(() => { /* 用量记录不值得影响一次真实对话 */ })
}

/**
 * 流水里记的是模型真名（评测算花费要用）。给界面看之前，内置服务商的模型一律并成这一个名字、带上 builtin 位
 * （红线：内置模型的名字不出主进程；界面按 builtin 位显示成本地化的「内置模型」）。哪些算内置由调用方给名单。
 */
export const BUILTIN_MODEL_LABEL = '内置模型'

export interface TodayModelUsage {
  model: string
  /** 内置服务商的模型：model 已经换成了 BUILTIN_MODEL_LABEL */
  builtin?: boolean
  /** 真实 prompt tokens 累计 = input + cacheRead + cacheWrite */
  prompt: number
  output: number
  cacheRead: number
  calls: number
  /** 实报成本累计（服务商未知定价时为 0） */
  cost: number
}

/**
 * 今日（本地时区）按模型聚合的调用量——用量信息卡"今日用量"分区的数据源。
 * 只在卡片展开时读一次，不进任何热路径。日志是严格追加的，时间戳单调递增：
 * 因此从文件末尾倒着扫，遇到第一条早于今日零点的记录即停——今日记录永远是
 * 尾部的一小段，8MB 封顶的日志绝大部分行连 JSON.parse 都不必做。只有当前
 * 一代整个文件都在今日之内时才需要继续翻上一代。读失败按空处理：卡片少一
 * 栏比报错强。前提是 ts 单调——系统时钟向后跳（NTP 校正/改时区）会让这里少
 * 算一段，对一张展示用的卡片是可接受的代价，不值得为它放弃早停。
 */
export async function readTodayUsageByModel(builtinModels: ReadonlySet<string> = new Set()): Promise<TodayModelUsage[]> {
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const dayStartMs = dayStart.getTime()
  const byModel = new Map<string, TodayModelUsage>()
  for (const path of [USAGE_LOG_PATH, USAGE_LOG_PATH + '.1']) {
    let text: string
    try {
      text = await readFile(path, 'utf-8')
    } catch {
      continue
    }
    const lines = text.split('\n')
    let reachedYesterday = false
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line.startsWith('{"ts"')) continue
      let record: any
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      const ts = Date.parse(record?.ts || '')
      if (!Number.isFinite(ts)) continue
      if (ts < dayStartMs) { reachedYesterday = true; break }
      if (record?.kind !== 'call') continue
      const builtin = builtinModels.has(record.model)
      const model = builtin ? BUILTIN_MODEL_LABEL : record.model
      const entry = byModel.get(model) || {
        model, ...(builtin ? { builtin } : {}), prompt: 0, output: 0, cacheRead: 0, calls: 0, cost: 0
      }
      entry.prompt += record.prompt || 0
      entry.output += record.output || 0
      entry.cacheRead += record.cacheRead || 0
      entry.calls += 1
      entry.cost += record.cost || 0
      byModel.set(model, entry)
    }
    if (reachedYesterday) break
  }
  // Array.from 而不是展开：tsconfig target 低于 es2015，展开 Map 迭代器过不了 tsc
  return Array.from(byModel.values()).sort((a, b) => b.prompt - a.prompt)
}

export interface ConversationUsage {
  /** 模型一共处理了多少 token（每次调用的 prompt + output 累计） */
  tokens: number
  /** 实报成本累计。只作参考：自定义端点的单价是模板的占位值，和账单对不上（见 tests/e2e/bench-cost.ts），界面上不拿它当钱数显示 */
  cost: number
  calls: number
  /** 按模型分开的 token 数，多的在前（内置模型并成一行，见 BUILTIN_MODEL_LABEL） */
  models: Array<{ model: string; tokens: number; builtin?: boolean }>
}

/**
 * 按对话汇总用量（团队总览用：每条任务花了多少）。组长、任务负责人、交接出去的成员、判定器的调用都记在
 * 派它的那条对话名下（conv = 对话 id 前 8 位），所以按这 8 位归并就是"这条任务一共花了多少"。
 * 只在总览要看时读一次；流水只留两代（各 8MB 封顶），更早的任务查不到就是 0——如实少算，不去估。
 */
export async function readUsageByConversation(conversationIds: string[], builtinModels: ReadonlySet<string> = new Set()): Promise<Record<string, ConversationUsage>> {
  const byPrefix = new Map<string, ConversationUsage>()
  for (const id of conversationIds) byPrefix.set(id.slice(0, 8), { tokens: 0, cost: 0, calls: 0, models: [] })
  if (byPrefix.size > 0) {
    for (const path of [USAGE_LOG_PATH, USAGE_LOG_PATH + '.1']) {
      const text = await readFile(path, 'utf-8').catch(() => '')
      for (const line of text.split('\n')) {
        // 先用 conv 把不相干的行筛掉，再解析：流水里绝大多数行不属于这个团队
        const entry = byPrefix.get(/"conv":"([^"]{8})"/.exec(line)?.[1] ?? '')
        if (!entry) continue
        let record: { kind?: string; cost?: number; prompt?: number; output?: number; model?: string }
        try { record = JSON.parse(line) } catch { continue }
        if (record.kind !== 'call') continue
        const tokens = (record.prompt || 0) + (record.output || 0)
        entry.tokens += tokens
        entry.cost += record.cost || 0
        entry.calls += 1
        if (!tokens || !record.model) continue
        const builtin = builtinModels.has(record.model)
        const model = builtin ? BUILTIN_MODEL_LABEL : record.model
        const row = entry.models.find(item => item.model === model)
        if (row) row.tokens += tokens
        else entry.models.push({ model, tokens, ...(builtin ? { builtin } : {}) })
      }
    }
    byPrefix.forEach(entry => entry.models.sort((a, b) => b.tokens - a.tokens))
  }
  return Object.fromEntries(conversationIds.map(id => [id, byPrefix.get(id.slice(0, 8))!]))
}
