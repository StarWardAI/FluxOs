import { describe, expect, it } from 'vitest'
import { countTextTokens } from '@fluxos/models/tokenCounter'
import {
  resolveModelHarnessFamily,
  resolveModelHarnessProfile,
  type ModelHarnessFamily,
} from './modelHarnessProfile'

describe('modelHarnessProfile (SPEC-17)', () => {
  it('routes DeepSeek models and providers to the deepseek harness profile', () => {
    expect(resolveModelHarnessFamily({ provider: 'deepseek', modelId: 'deepseek-chat' })).toBe('deepseek')
    expect(resolveModelHarnessFamily({ provider: 'deepseek', modelId: 'deepseek-reasoner' })).toBe('deepseek')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'deepseek-ai/DeepSeek-V3' })).toBe('deepseek')
    expect(resolveModelHarnessFamily({ provider: 'openrouter', modelId: 'deepseek/deepseek-r1' })).toBe('deepseek')
    expect(resolveModelHarnessFamily({ provider: 'deepseek' })).toBe('deepseek')

    const profile = resolveModelHarnessProfile({ provider: 'deepseek', modelId: 'deepseek-chat' })
    expect(profile.family).toBe('deepseek')
    expect(profile.section).toContain('<model_harness_profile family="deepseek">')
    expect(profile.guidance).toContain('zero mid-loop narration')
    expect(profile.guidance).toContain('Process exited with code')
    expect(profile.guidance).not.toContain('[exit code: N]')
    expect(profile.guidance).not.toContain('DO NOT EDIT')
  })

  it('routes Claude / Anthropic models to the anthropic harness profile', () => {
    expect(resolveModelHarnessFamily({ provider: 'anthropic', modelId: 'claude-sonnet-4-6' })).toBe('anthropic')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'anthropic/claude-opus-4-6' })).toBe('anthropic')
    expect(resolveModelHarnessFamily({ provider: 'anthropic' })).toBe('anthropic')

    const profile = resolveModelHarnessProfile({ provider: 'anthropic', modelId: 'claude-sonnet-4-6' })
    expect(profile.family).toBe('anthropic')
    expect(profile.section).toContain('<model_harness_profile family="anthropic">')
    expect(profile.guidance).toContain('speculative abstractions')
  })

  it('routes Codex, GPT-5, GPT-4, and o-series models to the openai-codex harness profile', () => {
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'gpt-5.2-codex' })).toBe('openai-codex')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'codex-mini-latest' })).toBe('openai-codex')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'o3' })).toBe('openai-codex')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'o4-mini' })).toBe('openai-codex')
    expect(resolveModelHarnessFamily({ provider: 'openrouter', modelId: 'openai/gpt-5' })).toBe('openai-codex')
    expect(resolveModelHarnessFamily({ provider: 'openai' })).toBe('openai-codex')

    const profile = resolveModelHarnessProfile({ provider: 'openai', modelId: 'gpt-5.2-codex' })
    expect(profile.family).toBe('openai-codex')
    expect(profile.section).toContain('<model_harness_profile family="openai-codex">')
    expect(profile.guidance).toContain('apply_patch')
  })

  it('routes non-OpenAI third-party or unspecified models to general even on OpenAI-compatible gateways', () => {
    expect(resolveModelHarnessFamily({})).toBe('general')
    expect(resolveModelHarnessFamily({ provider: 'google', modelId: 'gemini-2.5-pro' })).toBe('general')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'qwen3-coder-plus' })).toBe('general')
    expect(resolveModelHarnessFamily({ provider: 'openai', modelId: 'kimi-k2' })).toBe('general')
    expect(resolveModelHarnessFamily({ provider: 'custom', modelId: 'glm-4.5' })).toBe('general')
  })

  it('keeps every harness profile surgical and strictly <= 120 tokens', () => {
    const samples: Array<{ family: ModelHarnessFamily; provider?: string; modelId?: string }> = [
      { family: 'deepseek', provider: 'deepseek', modelId: 'deepseek-chat' },
      { family: 'anthropic', provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
      { family: 'openai-codex', provider: 'openai', modelId: 'gpt-5.2-codex' },
      { family: 'general', provider: 'google', modelId: 'gemini-2.5-pro' },
    ]
    for (const sample of samples) {
      const profile = resolveModelHarnessProfile(sample)
      expect(profile.family).toBe(sample.family)
      const tokenCount = countTextTokens(profile.section).tokens
      expect(tokenCount).toBeLessThanOrEqual(120)
    }
  })
})
