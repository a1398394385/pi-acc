import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { describe, expect, it } from 'vitest'
import { countTokens } from 'acc-tokenizer'
import { createPricing, localTokens, pricing } from '../src/measure.ts'

describe('createPricing with acc-tokenizer', () => {
  it('uses model-specific tokenizer counts for each model family', () => {
    const text = '这是一段用于验证 Pi ACC 多模型真实分词器与四字符估算差异的长中文技术说明文本。'
    const fallback = pricing.text(text)
    // 缺少原生绑定时，模型计数与默认估算可以相同，逐模型校验一致性即可。
    for (const model of ['openai/gpt-4o', 'deepseek-v4', 'minimax/MiniMax-M2.7']) {
      const modelPricing = createPricing(model)
      expect(modelPricing.text(text)).toBe(countTokens(model, text))
    }
    expect(pricing.text(text)).toBe(fallback)
  })

  it('isolates message price caches across model families', () => {
    const sharedMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '主动上下文压缩需要在切换模型时隔离词表缓存，避免复用旧模型估算结果。' },
      ],
      timestamp: 1,
    } as AgentMessage

    const fallbackPrice = localTokens([sharedMessage], pricing)
    const deepseekPrice = localTokens([sharedMessage], createPricing('deepseek-v4'))
    const gptPrice = localTokens([sharedMessage], createPricing('gpt-4o'))
    const kimiPrice = localTokens([sharedMessage], createPricing('kimi-k3'))

    expect(deepseekPrice).toBe(countTokens('deepseek-v4', '主动上下文压缩需要在切换模型时隔离词表缓存，避免复用旧模型估算结果。'))
    expect(gptPrice).toBe(countTokens('gpt-4o', '主动上下文压缩需要在切换模型时隔离词表缓存，避免复用旧模型估算结果。'))
    expect(kimiPrice).toBe(countTokens('kimi-k3', '主动上下文压缩需要在切换模型时隔离词表缓存，避免复用旧模型估算结果。'))
    // 再次读取默认回退与 DeepSeek 不互相污染
    expect(localTokens([sharedMessage], pricing)).toBe(fallbackPrice)
    expect(localTokens([sharedMessage], createPricing('deepseek-v4'))).toBe(deepseekPrice)
  })

  it('falls back to default pricing for unknown models and preserves fixed image budget', () => {
    const unknown = createPricing('local/custom-llama')
    expect(unknown).toBe(pricing)

    const imgMsg = {
      role: 'user',
      content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      timestamp: 2,
    } as AgentMessage
    expect(createPricing('gpt-4o').message(imgMsg)).toBe(1200)
  })
})
