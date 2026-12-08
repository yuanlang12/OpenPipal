import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 评测用的花费核算：按 Pi 模型目录里这个模型的**真实单价**算，四类 token 都计。
 *
 * 不用 App 自己记的 cost：自定义端点（provider=custom）的模型对象是拿同 provider 的模板合成的，
 * 单价是模板的占位值（实测输出被按 60 美元 / 百万算、提示词几乎不计），和账单对不上。
 * 这里只取 App 记下来的 token 数，单价另查。
 */

export interface TokenUsage { input: number; output: number; cacheRead: number; cacheWrite: number }
interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: Array<Rates & { inputTokensAbove: number }> }

const EMPTY: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
export const addUsage = (a: TokenUsage, b: Partial<TokenUsage>): TokenUsage => ({
  input: a.input + (b.input || 0), output: a.output + (b.output || 0),
  cacheRead: a.cacheRead + (b.cacheRead || 0), cacheWrite: a.cacheWrite + (b.cacheWrite || 0)
})

/** 单价（美元 / 百万 token）。目录里查不到这个模型就抛错——宁可不跑，也不拿猜的单价管预算 */
export function ratesFor(model: string, root = process.cwd()): Rates {
  const dataDir = join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
  for (const provider of ['openai', 'anthropic', 'google', 'deepseek']) {
    const file = join(dataDir, `${provider}.json`)
    if (!existsSync(file)) continue
    const byApi = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, { id: string; cost?: Rates }>>
    for (const models of Object.values(byApi)) {
      const hit = Object.values(models).find(entry => entry.id === model && entry.cost)
      if (hit?.cost) return hit.cost
    }
  }
  throw new Error(`Pi 模型目录里没有 ${model} 的单价，算不了花费`)
}

/** 一次模型调用的花费；提示词超过阶梯线按阶梯价 */
export function callCost(rates: Rates, usage: TokenUsage): number {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite
  const tier = (rates.tiers || []).filter(t => prompt > t.inputTokensAbove).sort((a, b) => b.inputTokensAbove - a.inputTokensAbove)[0]
  const r = tier || rates
  return (usage.input * r.input + usage.output * r.output + usage.cacheRead * r.cacheRead + usage.cacheWrite * r.cacheWrite) / 1e6
}

export interface RunCost { main: number; helpers: number; total: number; mainCalls: number; tokens: TokenUsage }

/**
 * 一趟的花费 = usage.jsonl 里的每一条 call 行，逐次按阶梯算：对话自己的调用算 main，请来的帮手（子代理，行上带 actor）的调用算 helpers。
 * 老版本的流水里没有帮手的行（那时它们的用量只跟着工具结果走）：流水里一条带 actor 的都没有时，才用调用方从工具结果里收来的合计
 * （只有合计、没有逐次，按基础价算），两边不会重复算。
 * 2026-12-01 之前这一项叫 members（那时项目里有成员，交接给成员也是子代理调用）。
 */
export function runCost(usageLogPath: string, helperUsages: Array<Partial<TokenUsage> & { modelId?: string }>, fallbackModel: string): RunCost {
  let main = 0
  let mainCalls = 0
  let helpers = 0
  let loggedHelpers = false
  let tokens = { ...EMPTY }
  if (existsSync(usageLogPath)) {
    for (const line of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!line.includes('"kind":"call"')) continue
      const row = JSON.parse(line) as TokenUsage & { model?: string; actor?: string }
      const usage = addUsage(EMPTY, row)
      const cost = callCost(ratesFor(row.model || fallbackModel), usage)
      tokens = addUsage(tokens, usage)
      if (row.actor) { helpers += cost; loggedHelpers = true } else { main += cost; mainCalls++ }
    }
  }
  for (const usage of loggedHelpers ? [] : helperUsages) {
    const full = addUsage(EMPTY, usage)
    helpers += callCost({ ...ratesFor(usage.modelId || fallbackModel), tiers: [] }, full)
    tokens = addUsage(tokens, full)
  }
  return { main, helpers, total: main + helpers, mainCalls, tokens }
}
