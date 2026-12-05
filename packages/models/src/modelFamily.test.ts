import { describe, expect, it } from 'vitest'
import { createEmptyConfig, setConfigValue } from './config'
import {
  isDeepSeekFlashFamily,
  isDeepSeekFlashVariant,
  isDeepSeekProFamily,
  isModernOpenAIResponsesModel,
  isNonAgentUtility,
  looksLikeClaudeModel,
  looksLikeDeepSeekModel,
  looksLikeGlmModel,
  looksLikeKimiModel,
  resolveOpenAICacheLifetimeMode,
  stripCalendarDateStamps,
} from './modelFamily'

describe('modelFamily wire-protocol and explicit metadata helpers', () => {
  it('recognizes OpenAI Responses-preferred models and DeepSeek wire-protocol families', () => {
    expect(isModernOpenAIResponsesModel('gpt-5')).toBe(true)
    expect(isModernOpenAIResponsesModel('gpt-5-mini')).toBe(true)
    expect(isModernOpenAIResponsesModel('openai/gpt-5-codex')).toBe(true)
    expect(isModernOpenAIResponsesModel('codex-mini-latest')).toBe(true)
    expect(isModernOpenAIResponsesModel('o3-mini')).toBe(true)
    expect(isModernOpenAIResponsesModel('o4-mini')).toBe(true)
    expect(isModernOpenAIResponsesModel('gpt-4o')).toBe(false)
    expect(isModernOpenAIResponsesModel('gpt-4.1')).toBe(false)
    expect(isModernOpenAIResponsesModel('gpt-compatible-model')).toBe(false)

    expect(isDeepSeekProFamily('deepseek-reasoner')).toBe(true)
    expect(isDeepSeekProFamily('deepseek-r1')).toBe(true)
    expect(isDeepSeekFlashFamily('deepseek-chat')).toBe(true)
    expect(isDeepSeekFlashFamily('deepseek-flash')).toBe(true)
  })

  it('resolves OpenAI prompt cache lifetime from explicit capabilities first, then known retention families', () => {
    expect(resolveOpenAICacheLifetimeMode('custom-gateway-model', {
      supportedParameters: ['tools', 'prompt_cache_options'],
    })).toBe('options_30m')
    expect(resolveOpenAICacheLifetimeMode('custom-gateway-model', {
      supportedParameters: ['tools', 'prompt_cache_retention'],
    })).toBe('retention_24h')

    expect(resolveOpenAICacheLifetimeMode('gpt-4.1')).toBe('retention_24h')
    expect(resolveOpenAICacheLifetimeMode('gpt-5')).toBe('retention_24h')
    expect(resolveOpenAICacheLifetimeMode('o3')).toBe('retention_24h')
    expect(resolveOpenAICacheLifetimeMode('codex-mini-latest')).toBe('retention_24h')
    expect(resolveOpenAICacheLifetimeMode('gpt-4o')).toBe('none')
    expect(resolveOpenAICacheLifetimeMode('custom-gateway-model')).toBe('none')
  })

  it('supports configuring and clearing subAgentModels role and tier slots via setConfigValue', () => {
    let cfg = {
      ...createEmptyConfig(),
      provider: 'openai' as const,
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
    }
    cfg = setConfigValue(cfg, 'subAgentModel.fast', 'gpt-5-mini')
    cfg = setConfigValue(cfg, 'subAgentModel:reviewer', 'claude-sonnet-4-5')
    expect(cfg.subAgentModels).toEqual({
      fast: 'gpt-5-mini',
      reviewer: 'claude-sonnet-4-5',
    })

    cfg = setConfigValue(cfg, 'subAgentModel.fast', 'inherit')
    expect(cfg.subAgentModels).toEqual({
      reviewer: 'claude-sonnet-4-5',
    })

    cfg = setConfigValue(cfg, 'subAgentModel.reviewer', 'off')
    expect(cfg.subAgentModels).toBeUndefined()
  })

  it('exposes vendor predicates, flash variant gating, non-agent utility filtering, and date stripping', () => {
    expect(looksLikeKimiModel('moonshotai/kimi-k2')).toBe(true)
    expect(looksLikeKimiModel('moonshot-v1-32k')).toBe(true)
    expect(looksLikeDeepSeekModel('deepseek/deepseek-reasoner')).toBe(true)
    expect(looksLikeClaudeModel('anthropic/claude-sonnet-4-5')).toBe(true)
    expect(looksLikeGlmModel('glm-4.5')).toBe(true)
    expect(looksLikeGlmModel('chatglm3-6b')).toBe(true)
    expect(looksLikeGlmModel('zhipuai/glm-4.5')).toBe(true)
    expect(looksLikeGlmModel('zai/glm-4.5-air')).toBe(true)
    expect(looksLikeGlmModel('gpt-5')).toBe(false)

    expect(isDeepSeekFlashVariant('deepseek-flash')).toBe(true)
    expect(isDeepSeekFlashVariant('deepseek-chat')).toBe(false)

    expect(isNonAgentUtility('text-embedding-3-small')).toBe(true)
    expect(isNonAgentUtility('dall-e-3')).toBe(true)
    expect(isNonAgentUtility('gpt-image-1')).toBe(true)
    expect(isNonAgentUtility('gpt-5')).toBe(false)

    expect(stripCalendarDateStamps('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    expect(stripCalendarDateStamps('deepseek-reasoner-0528')).toBe('deepseek-reasoner')
  })
})
