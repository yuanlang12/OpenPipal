import { expect, test } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { realModelConfig } from './live-helpers'

/**
 * 一次性探针：对话中途往工具表里加几个工具，这一次调用还吃不吃得到缓存。
 * 回答的问题：内置工具能不能做「先搜索再加载」而不赔掉缓存（docs/claude/context-budget.md「固定开销」）。
 * 直接打模型接口，不起 App。请求体取自固定开销探针记下的真实请求（真的系统提示词 + 真的 29 个工具）。
 *   OPENPIPAL_TOOL_CACHE_PROBE=1 [OPENPIPAL_LIVE_PRESET=v4.1-flash] [PROBE_ROUNDS=2] npx playwright test tool-table-cache-probe --workers=1 --reporter=list
 * 每一趟 5 次调用（每次开头换一个随机串，各趟互不沾缓存）：
 *   1 少一族工具，第一次          → 预期不命中
 *   2 原样再发一次                → 对照：缓存建起来了
 *   3 对话往后接一问一答          → 对照：正常接话命中
 *   4 再接一问一答 + 把那一族工具接在工具表末尾 → 要量的就是这一次
 *   5 第 4 次原样再发             → 对照：新工具表也能建缓存
 * 记录：tests/artifacts/tool-table-cache/round-N.json（每次调用接口回的 usage，原样）。
 */
const ON = !!process.env.OPENPIPAL_TOOL_CACHE_PROBE
const OUT = 'tests/artifacts/tool-table-cache'
const ROUNDS = Number(process.env.PROBE_ROUNDS || 2)
const LATER = ['create_artifact', 'edit_artifact', 'read_artifact', 'render_artifact', 'export_artifact', 'copy_starter_component', 'create_visualizer']
const WAIT_MS = 8000

type Usage = Record<string, unknown> & { prompt_tokens?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
const cachedOf = (usage: Usage): number => Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0)

test.describe('工具表中途变化丢不丢缓存（真模型）', () => {
  test.skip(!ON, '真模型，默认不跑。OPENPIPAL_TOOL_CACHE_PROBE=1 npx playwright test tool-table-cache-probe --workers=1')
  test('对话中途把一族工具接到工具表末尾', async () => {
    test.setTimeout(ROUNDS * 240_000)
    const config = await realModelConfig()
    test.skip(!config, '没有可用的模型配置')
    console.log(`[探针] 接口形状：provider=${String(config!.provider)} apiFormat=${String(config!.apiFormat ?? '(默认 openai)')} 路径=${new URL(String(config!.baseUrl)).pathname}`)
    const RECORD = 'tests/artifacts/fixed-context/openpipal-general.jsonl'
    test.skip(!existsSync(RECORD), '先跑一次 fixed-context-probe 记下真实请求')
    const recorded = readFileSync(RECORD, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { method: string; body: string })
      .filter(row => row.method === 'POST').map(row => JSON.parse(row.body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> })
      .find(body => body.tools?.length)!
    const system = recorded.messages[0].content as string
    const small = recorded.tools!.filter(tool => !LATER.includes(tool.function.name))
    const big = [...small, ...recorded.tools!.filter(tool => LATER.includes(tool.function.name))]
    // 一段几千 token 的正文，让"工具表后面的对话"有分量：命中多少一眼看得出是只保住了系统提示词还是整段都在
    const filler = Array.from({ length: 400 }, (_, i) => `第 ${i + 1} 条记录：订单 ${1000 + i * 7}，金额 ${(i * 13.7 + 5).toFixed(2)} 元，状态 ${i % 3 === 0 ? '已发货' : '待处理'}。`).join('\n')
    mkdirSync(OUT, { recursive: true })

    // OpenCode Go 的请求地址随 Pi 的模型目录走（App 里由 config-manager 认领），并且每条对话要带一个路由头
    const base = config!.provider === 'opencode-go' ? 'https://opencode.ai/inference/go/openai/v1' : String(config!.baseUrl).replace(/\/$/, '')
    let session = ''
    const call = async (tools: unknown[], messages: unknown[]): Promise<{ usage: Usage; opencode?: unknown }> => {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(config!.apiKey)}`, 'x-opencode-session': session },
        body: JSON.stringify({ model: config!.model, stream: false, max_tokens: 64, messages, tools })
      })
      const text = await response.text()
      expect(response.ok, `接口回 ${response.status}：${text.slice(0, 300)}`).toBe(true)
      const parsed = JSON.parse(text) as { usage: Usage; opencode?: unknown }
      return { usage: parsed.usage, opencode: parsed.opencode }
    }

    for (let round = 1; round <= ROUNDS; round++) {
      session = randomBytes(16).toString('hex')
      const sys = { role: 'system', content: `probe ${randomBytes(8).toString('hex')}\n${system}` }
      const m1 = [sys, { role: 'user', content: `下面是今天的订单记录，先记着，等我问。\n${filler}` }]
      const m2 = [...m1, { role: 'assistant', content: '记下了。', reasoning_content: '' }, { role: 'user', content: '一共多少条？只回数字。' }]
      const m3 = [...m2, { role: 'assistant', content: '400', reasoning_content: '' }, { role: 'user', content: '第 1 条的订单号是多少？只回数字。' }]
      const steps: Array<{ step: string; tools: number; usage: Usage; opencode?: unknown }> = []
      const run = async (step: string, tools: unknown[], messages: unknown[]): Promise<void> => {
        const { usage, opencode } = await call(tools, messages)
        steps.push({ step, tools: tools.length, usage, opencode })
        console.log(`[探针] 第 ${round} 趟 · ${step}：工具 ${tools.length} 个，输入 ${usage.prompt_tokens}，命中缓存 ${cachedOf(usage)}，输出 ${String(usage.completion_tokens)}，计入额度 ${JSON.stringify(opencode ?? null)}`)
        await new Promise(resolve => setTimeout(resolve, WAIT_MS))
      }
      await run('1 第一次', small, m1)
      await run('2 原样再发', small, m1)
      await run('3 接一问一答', small, m2)
      await run('4 接一问一答 + 工具表末尾加一族', big, m3)
      await run('5 第 4 次原样再发', big, m3)
      writeFileSync(join(OUT, `round-${round}.json`), JSON.stringify({ model: config!.model, host: new URL(base).host, added: LATER, steps }, null, 2))
    }
  })
})
