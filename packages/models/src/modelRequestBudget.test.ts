import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_REQUEST_MAX_TOKENS,
  MAX_MODEL_OUTPUT_TOKENS,
  clearLearnedMaxOutputTokens,
  combineMaxOutputTokens,
  defaultMaxTokensForModel,
  estimateRequestInputTokens,
  fitThinkingBudget,
  getLearnedMaxOutputTokens,
  recordLearnedMaxOutputTokens,
  resolveRequestMaxTokens,
} from './modelRequestBudget'

describe('model request output budget (SPEC-23)', () => {
  afterEach(() => {
    clearLearnedMaxOutputTokens()
  })

  it('uses 65,536 as the fallback default for stranger models', () => {
    expect(DEFAULT_REQUEST_MAX_TOKENS).toBe(65_536)
    expect(MAX_MODEL_OUTPUT_TOKENS).toBe(256_000)
    expect(resolveRequestMaxTokens(undefined)).toBe(65_536)
    expect(defaultMaxTokensForModel()).toBe(65_536)
  })

  it('tracks endpoint-scoped learned max output token ceilings monotonically', () => {
    expect(getLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next')).toBeUndefined()
    recordLearnedMaxOutputTokens('https://relay.example/v1/chat/completions/', 'Acme-Coder-Next', 16_384)
    expect(getLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next')).toBe(16_384)
    // Different endpoint for the same model name remains isolated
    expect(getLearnedMaxOutputTokens('https://other.example/v1/chat/completions', 'acme-coder-next')).toBeUndefined()
    // Lower ceiling narrows monotonically; higher value does not inflate a learned hardware ceiling
    recordLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next', 8_192)
    recordLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next', 32_768)
    expect(getLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next')).toBe(8_192)

    expect(combineMaxOutputTokens(undefined, 8_192)).toBe(8_192)
    expect(combineMaxOutputTokens(65_536, 8_192)).toBe(8_192)
    expect(combineMaxOutputTokens(4_096, 8_192)).toBe(4_096)

    clearLearnedMaxOutputTokens()
    expect(getLearnedMaxOutputTokens('https://relay.example/v1/chat/completions', 'acme-coder-next')).toBeUndefined()
  })

  it('caps unconfigured ultra-large model output limits at 256,000 while honoring explicit overrides up to model limit', () => {
    expect(resolveRequestMaxTokens(undefined, 393_216)).toBe(256_000)
    expect(resolveRequestMaxTokens(undefined, 384_000)).toBe(256_000)
    expect(resolveRequestMaxTokens(undefined, 128_000)).toBe(128_000)
    expect(resolveRequestMaxTokens(393_216, 384_000)).toBe(384_000)
    expect(resolveRequestMaxTokens(393_216, 393_216)).toBe(393_216)

    expect(defaultMaxTokensForModel(393_216, 1_048_576)).toBe(256_000)
    expect(defaultMaxTokensForModel(128_000, 200_000)).toBe(128_000)
    expect(defaultMaxTokensForModel(8_192, 200_000)).toBe(8_192)
    expect(defaultMaxTokensForModel(undefined, 16_000)).toBe(16_000)
  })

  it('normalizes invalid configured values', () => {
    expect(resolveRequestMaxTokens(0, 8_192)).toBe(8_192)
    expect(resolveRequestMaxTokens(Number.NaN, undefined)).toBe(DEFAULT_REQUEST_MAX_TOKENS)
  })

  it('leaves base maxTokens untouched when headroom fits comfortably, and clamps dynamically when input + maxTokens approaches contextWindow', () => {
    // Fits comfortably inside 1M context window -> exact 256,000 untouched
    expect(resolveRequestMaxTokens(256_000, 393_216, {
      contextWindow: 1_048_576,
      estimatedInputTokens: 10_000,
    })).toBe(256_000)

    // Small normal turns preserve exact deterministic configured values
    expect(resolveRequestMaxTokens(4_096, undefined, {
      contextWindow: 200_000,
      estimatedInputTokens: 2_000,
    })).toBe(4_096)

    // Kimi K2.7 style 262,144 context window with 50,000 input tokens -> clamps safely below remaining room
    const clampedLarge = resolveRequestMaxTokens(256_000, 393_216, {
      contextWindow: 262_144,
      estimatedInputTokens: 50_000,
    })
    expect(clampedLarge).toBeLessThanOrEqual(262_144 - 50_000 - 4_096)
    expect(clampedLarge).toBe(204_644)

    // Tight context window switches from 15% ratio margin to 4,096 fixed safety margin below 32,768 room
    const clampedTight = resolveRequestMaxTokens(32_768, 64_000, {
      contextWindow: 200_000,
      estimatedInputTokens: 180_000,
    })
    expect(clampedTight).toBe(15_904)

    // Extreme saturation never drops below 1,024 floor
    expect(resolveRequestMaxTokens(32_768, 64_000, {
      contextWindow: 65_536,
      estimatedInputTokens: 64_000,
    })).toBe(1_024)
  })

  it('counts inline base64 images at a fixed vision budget instead of raw base64 text length', () => {
    const hugeBase64 = 'A'.repeat(400_000)
    const tokensWithImage = estimateRequestInputTokens({
      systemPrompt: 'You are a helpful coding agent.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this screenshot.' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${hugeBase64}` } },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: hugeBase64 } },
          ],
        },
      ],
    })
    expect(tokensWithImage).toBeGreaterThanOrEqual(3_000)
    expect(tokensWithImage).toBeLessThan(4_000)
  })

  it('fits Anthropic thinking.budget_tokens safely inside clamped maxTokens', () => {
    expect(fitThinkingBudget(8_192, 32_768)).toBe(8_192)
    expect(fitThinkingBudget(32_768, 16_384)).toBe(Math.floor(16_384 * 0.8))
    expect(fitThinkingBudget(8_192, 2_048)).toBe(1_024)
    expect(fitThinkingBudget(8_192, 1_024)).toBe(1_023)
  })
})
