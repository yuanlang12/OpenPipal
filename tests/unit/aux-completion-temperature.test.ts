/**
 * 辅助路径（标题 / 记忆抽取 / Pal 抽取 / 做梦）的 temperature 只发给不思考的模型。
 * 2026-11-06 验收实案：OpenAI 推理模型 gpt-6.1-sol / gpt-5.6-sol / gpt-6-luna 带 temperature 就 400
 * "Unsupported parameter: 'temperature'"，标题生成每轮失败、退回截断首句。
 */
import { describe, it, expect } from 'vitest'
import { getModel } from '@earendil-works/pi-ai/compat'
import { auxCompletionTuning, type ModelConfig } from '../../src/main/config-manager'

const mc = (patch: Partial<ModelConfig> = {}): ModelConfig => ({ apiKey: 'x', baseUrl: '', model: 'm', ...patch } as ModelConfig)

describe('auxCompletionTuning 的 temperature', () => {
  it('OpenAI 推理模型（Pi 目录标 reasoning）一律不发 temperature', () => {
    for (const id of ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6.1-terra']) {
      const model = getModel('openai' as never, id as never) as { reasoning?: unknown }
      expect(model?.reasoning, id).toBe(true)
      expect(auxCompletionTuning(mc(), model, 30, 0.3).temperature, id).toBeUndefined()
    }
  })

  it('用户把思考能力位关掉，只要模型本身是推理模型，照样不发', () => {
    expect(auxCompletionTuning(mc({ supportsThinking: false }), { reasoning: true }, 30, 0.3).temperature).toBeUndefined()
  })

  it('这次要开思考（自定义端点能力位）时不发', () => {
    const tune = auxCompletionTuning(mc({ supportsThinking: true }), { reasoning: false }, 30, 0.3)
    expect(tune).toEqual({ reasoning: 'low', maxTokens: 30 + 2048, temperature: undefined })
  })

  it('不思考的普通模型照旧发调用方给的值，0 也要原样发', () => {
    const plain = getModel('openai' as never, 'gpt-4.1' as never) as { reasoning?: unknown }
    expect(plain?.reasoning).toBe(false)
    expect(auxCompletionTuning(mc(), plain, 30, 0.3)).toEqual({ reasoning: undefined, maxTokens: 30, temperature: 0.3 })
    expect(auxCompletionTuning(mc(), plain, 128, 0).temperature).toBe(0)
  })

  it('调用方没给就不发', () => {
    expect(auxCompletionTuning(mc(), { reasoning: false }, 30).temperature).toBeUndefined()
  })
})
