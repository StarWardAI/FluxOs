import { describe, expect, it } from 'vitest'
import { createEmptyConfig, setConfigValue } from './config'
import {
  compareModelVersion,
  isDeepSeekFlashFamily,
  isDeepSeekFlashVariant,
  isDeepSeekProFamily,
  isDefaultReasoningFamily,
  isModernOpenAIResponsesModel,
  isNonAgentUtility,
  looksLikeClaudeModel,
  looksLikeDeepSeekModel,
  looksLikeGlmModel,
  looksLikeKimiModel,
  parseModelIdentity,
  resolveOpenAICacheLifetimeMode,
  stripCalendarDateStamps,
} from './modelFamily'

describe('modelFamily structural and generation parser (zero hardcoded release IDs)', () => {
  it('parses vendor family, numeric generation tuples, variant tokens, and tier classes across generations', () => {
    expect(parseModelIdentity('gpt-6.2-astra')).toMatchObject({
      namespace: '',
      family: 'gpt',
      version: [6, 2],
      tierClass: 'standard',
      variantTokens: ['astra'],
      isNonAgentUtility: false,
    })

    expect(parseModelIdentity('openai/gpt-6.2-astra-mini')).toMatchObject({
      namespace: 'openai',
      family: 'gpt',
      version: [6, 2],
      tierClass: 'fast',
      variantTokens: ['astra'],
    })

    expect(parseModelIdentity('claude-opus-5-5-20261022')).toMatchObject({
      family: 'claude',
      version: [5, 5],
      tierClass: 'heavy',
    })

    expect(parseModelIdentity('claude-sonnet-5.5')).toMatchObject({
      family: 'claude',
      version: [5, 5],
      tierClass: 'balanced',
    })

    expect(parseModelIdentity('deepseek-v5-flash')).toMatchObject({
      family: 'deepseek',
      version: [5],
      tierClass: 'fast',
    })

    expect(parseModelIdentity('kimi-k3-turbo')).toMatchObject({
      family: 'kimi',
      version: [3],
      tierClass: 'fast',
    })

    expect(parseModelIdentity('text-embedding-3-large').isNonAgentUtility).toBe(true)
  })

  it('compares numeric model versions without string sorting bugs', () => {
    expect(compareModelVersion([6, 2], [5, 6])).toBe(1)
    expect(compareModelVersion([10, 0], [6, 2])).toBe(1)
    expect(compareModelVersion([6], [6, 0])).toBe(0)
    expect(compareModelVersion([6], [6, 2])).toBe(-1)
  })

  it('recognizes modern OpenAI Responses models and DeepSeek families across future versions', () => {
    expect(isModernOpenAIResponsesModel('gpt-6.2-astra')).toBe(true)
    expect(isModernOpenAIResponsesModel('gpt-7-pro')).toBe(true)
    expect(isModernOpenAIResponsesModel('o5-mini')).toBe(true)
    expect(isModernOpenAIResponsesModel('gpt-compatible-model')).toBe(false)

    expect(isDeepSeekProFamily('deepseek-v5-pro')).toBe(true)
    expect(isDeepSeekProFamily('deepseek-r2')).toBe(true)
    expect(isDeepSeekFlashFamily('deepseek-v5-flash')).toBe(true)
    expect(isDefaultReasoningFamily('o5')).toBe(true)
    expect(isDefaultReasoningFamily('deepseek-v5-pro')).toBe(true)
    expect(isDefaultReasoningFamily('gpt-6.2-astra')).toBe(true)
    expect(isDefaultReasoningFamily('openai/gpt-5.2-codex')).toBe(true)
    expect(isDefaultReasoningFamily('codex-mini-latest')).toBe(true)
    // Pure non-reasoning chat/audio snapshots and pre-GPT-5 families stay false
    expect(isDefaultReasoningFamily('gpt-5-chat-latest')).toBe(false)
    expect(isDefaultReasoningFamily('gpt-5.2-chat')).toBe(false)
    expect(isDefaultReasoningFamily('gpt-5-realtime-preview')).toBe(false)
    expect(isDefaultReasoningFamily('gpt-4o')).toBe(false)
    expect(isDefaultReasoningFamily('gpt-4.1')).toBe(false)
  })

  it('resolves OpenAI prompt cache lifetime from capabilities first, then numeric generation', () => {
    expect(resolveOpenAICacheLifetimeMode('gpt-6.2-astra')).toBe('options_30m')
    expect(resolveOpenAICacheLifetimeMode('custom-gateway-model', {
      supportedParameters: ['tools', 'prompt_cache_options'],
    })).toBe('options_30m')
    expect(resolveOpenAICacheLifetimeMode('custom-gateway-model', {
      supportedParameters: ['tools', 'prompt_cache_retention'],
    })).toBe('retention_24h')
  })

  it('supports configuring and clearing subAgentModels role and tier slots via setConfigValue', () => {
    let cfg = {
      ...createEmptyConfig(),
      provider: 'openai' as const,
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6.2-astra',
    }
    cfg = setConfigValue(cfg, 'subAgentModel.fast', 'gpt-6.2-astra-mini')
    cfg = setConfigValue(cfg, 'subAgentModel:reviewer', 'claude-sonnet-5-5')
    expect(cfg.subAgentModels).toEqual({
      fast: 'gpt-6.2-astra-mini',
      reviewer: 'claude-sonnet-5-5',
    })

    cfg = setConfigValue(cfg, 'subAgentModel.fast', 'inherit')
    expect(cfg.subAgentModels).toEqual({
      reviewer: 'claude-sonnet-5-5',
    })

    cfg = setConfigValue(cfg, 'subAgentModel.reviewer', 'off')
    expect(cfg.subAgentModels).toBeUndefined()
  })

  it('exposes canonical vendor/family predicates, flash variant gating, non-agent utility filtering, and date stripping', () => {
    expect(looksLikeKimiModel('moonshotai/kimi-k3')).toBe(true)
    expect(looksLikeKimiModel('moonshot-v1-32k')).toBe(true)
    expect(looksLikeDeepSeekModel('pro/deepseek-v4-pro-0813')).toBe(true)
    expect(looksLikeClaudeModel('anthropic/claude-opus-5-5')).toBe(true)
    expect(looksLikeGlmModel('glm-5.3')).toBe(true)
    expect(looksLikeGlmModel('chatglm3-6b')).toBe(true)
    expect(looksLikeGlmModel('zhipuai/glm-5')).toBe(true)
    expect(looksLikeGlmModel('zai/glm-5-air')).toBe(true)
    expect(looksLikeGlmModel('gpt-6.2-astra')).toBe(false)

    expect(isDeepSeekFlashVariant('deepseek-flash')).toBe(true)
    expect(isDeepSeekFlashVariant('deepseek-v5.1-flash')).toBe(true)
    expect(isDeepSeekFlashVariant('deepseek-chat')).toBe(false)

    expect(isNonAgentUtility('text-embedding-3-small')).toBe(true)
    expect(isNonAgentUtility('dall-e-3')).toBe(true)
    expect(isNonAgentUtility('gpt-image-1')).toBe(true)
    expect(isNonAgentUtility('gpt-6.2-astra')).toBe(false)

    expect(stripCalendarDateStamps('claude-opus-5-5-20261022')).toBe('claude-opus-5-5')
    expect(stripCalendarDateStamps('deepseek-v4-pro-0813')).toBe('deepseek-v4-pro')
  })
})
