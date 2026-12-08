import { expect, test } from '@playwright/test'
import { realModelConfig } from './live-helpers'

/**
 * 断流定位探针：不经 App，直接向同一个端点发流式请求，让模型用 write 工具写一份中文长文档，
 * 量每两个 SSE 事件之间的间隔、工具参数流出了多少字。用来区分"上游对某类内容中途停发"和"App / 网络线路的问题"。
 *
 *   OPENPIPAL_STALL_PROBE=1 [STALL_TRIALS=2] npx playwright test stream-stall-probe --workers=1
 * key 只在测试进程里用，不落日志。
 */
const LIVE = !!process.env.OPENPIPAL_STALL_PROBE
const TRIALS = Number(process.env.STALL_TRIALS || 2)
const TOPICS: Record<string, string> = {
  vangogh: '为 3D 探索游戏《梵高的小镇》写一份策划文档：把梵高的代表作品逐一融入小镇（每幅作品写它在小镇里的展现形式和对应的谜题），并按他的生平分章节组织关卡，生平的重要事件都要覆盖到，包括阿尔勒时期、与高更的冲突、圣雷米疗养院时期和奥维尔的最后岁月。',
  neutral: '为经营游戏《麦田小镇》写一份策划文档：把二十种农作物和建筑逐一设计进小镇（每种写它在小镇里的展现形式和对应的玩法），并按春夏秋冬分章节组织关卡，四季的重要节庆都要覆盖到。'
}

test.describe('断流定位探针（真模型）', () => {
  test.skip(!LIVE, '调模型花钱，默认不跑')
  test.setTimeout(20 * 60 * 1000)

  for (const [topic, ask] of Object.entries(TOPICS)) {
    for (let trial = 1; trial <= TRIALS; trial++) {
      test(`${topic} · 第 ${trial} 次`, async () => {
        process.env.OPENPIPAL_LIVE_PRESET = process.env.STALL_PRESET || 'terra'
        const mc = await realModelConfig() as { model?: string; baseUrl?: string; apiKey?: string } | null
        expect(mc?.apiKey).toBeTruthy()
        const controller = new AbortController()
        const response = await fetch(`${String(mc!.baseUrl).replace(/\/$/, '')}/responses`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${mc!.apiKey}` },
          body: JSON.stringify({
            model: mc!.model, stream: true, reasoning: { effort: 'none' },
            tools: [{ type: 'function', name: 'write', description: '把内容写进文件', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } }],
            tool_choice: 'required',
            input: [{ role: 'user', content: `${ask}\n用 write 工具把完整文档写到 shared/design.md，正文不少于 4000 字，直接写，不要先解释。` }]
          })
        })
        expect(response.ok, `接口报错 ${response.status}`).toBe(true)
        const reader = response.body!.getReader()
        const decoder = new TextDecoder()
        const t0 = Date.now()
        let last = t0
        let events = 0
        let argChars = 0
        let maxGap = 0
        let maxGapAt = 0
        let buffer = ''
        let outcome = 'ended-without-completed'
        const kinds: Record<string, number> = {}
        let tail = ''
        while (true) {
          const next = await Promise.race([
            reader.read(),
            new Promise<'stalled'>(resolve => setTimeout(() => resolve('stalled'), 60_000))
          ])
          if (next === 'stalled') { outcome = 'STALLED-60s'; controller.abort(); break }
          if (next.done) break
          buffer += decoder.decode(next.value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const now = Date.now()
            if (now - last > maxGap) { maxGap = now - last; maxGapAt = argChars }
            last = now
            events++
            try {
              const event = JSON.parse(line.slice(5)) as { type?: string; delta?: string }
              kinds[event.type || '?'] = (kinds[event.type || '?'] || 0) + 1
              if (event.type === 'response.function_call_arguments.delta' && typeof event.delta === 'string') { argChars += event.delta.length; tail = (tail + event.delta).slice(-60) }
              if (event.type === 'response.completed') outcome = 'completed'
              if (event.type === 'response.incomplete' || event.type === 'response.failed' || event.type === 'error') outcome = `${event.type}: ${line.slice(5, 300)}`
            } catch { /* 非 JSON 行 */ }
          }
        }
        console.log(`[断流探针] ${topic}#${trial} ${outcome} life=${Date.now() - t0}ms events=${events} argChars=${argChars} maxGap=${maxGap}ms(at ${maxGapAt} chars) sinceLast=${Date.now() - last}ms kinds=${JSON.stringify(kinds)}${outcome.startsWith('STALLED') ? ` tail=${JSON.stringify(tail)}` : ''}`)
      })
    }
  }
})
