import { describe, expect, it } from 'vitest'
import {
  formatNativeReasoningSetting,
  getModelReasoningCapabilities,
  normalizeNativeReasoningConfig,
  resolveNativeReasoningRequest,
} from './modelRegistry'
import type { ModelCapabilities } from './config'

describe('modelRegistry', () => {
  it('relies on explicit metadata and does not regex-guess reasoning capabilities from model names', () => {
    expect(getModelReasoningCapabilities('gpt-4.1')).toBeNull()
    expect(getModelReasoningCapabilities('gpt-5')).toBeNull()
    expect(getModelReasoningCapabilities('o3')).toBeNull()
    expect(getModelReasoningCapabilities('deepseek-reasoner', 'deepseek')).toBeNull()
    expect(getModelReasoningCapabilities('deepseek-flash', 'deepseek')).toBeNull()
    expect(getModelReasoningCapabilities('deepseek-chat', 'deepseek')).toBeNull()
    expect(getModelReasoningCapabilities('claude-sonnet-4-5', 'anthropic')).toBeNull()
    expect(getModelReasoningCapabilities('vendor/glm-model', 'glm')).toBeNull()
    expect(getModelReasoningCapabilities('vendor/kimi-model', 'kimi')).toBeNull()
    expect(getModelReasoningCapabilities('vendor/open-model', 'openai')).toBeNull()
    expect(getModelReasoningCapabilities('gpt-5', 'openai', { reasoning: false })).toBeNull()
  })

  it('uses reasoning effort metadata advertised by an API', () => {
    const discovered: ModelCapabilities = {
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
      supportedParameters: ['reasoning_effort'],
    }

    expect(resolveNativeReasoningRequest(
      'vendor/new-model',
      { effort: 'high' },
      'custom',
      discovered,
    )).toMatchObject({ reasoningEffort: 'high' })
  })

  it('narrows effort choices to advertised values', () => {
    const discovered: ModelCapabilities = {
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
      supportedParameters: ['reasoning_effort'],
    }

    expect(getModelReasoningCapabilities('vendor/new-model', 'custom', discovered)?.efforts).toEqual(['low', 'high'])
    expect(normalizeNativeReasoningConfig('vendor/new-model', { effort: 'max' }, 'custom', discovered)?.effort).toBe('low')
  })

  it('treats an explicit OpenAI reasoning declaration as effort control without effort metadata', () => {
    expect(getModelReasoningCapabilities('vendor/gpt-like', 'openai', { reasoning: true })?.control).toBe('effort')
    expect(getModelReasoningCapabilities('vendor/gpt-like', 'openai', { reasoning: true })?.efforts).toContain('high')
  })

  it('exposes adjustable effort controls when custom or DeepSeek endpoints declare reasoning without fixed locking', () => {
    const customCapability = getModelReasoningCapabilities('vendor/model', 'custom', { reasoning: true })
    expect(customCapability?.control).toBe('effort')
    expect(customCapability?.supportsToggle).toBe(true)
    expect(customCapability?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    const deepSeekCapability = getModelReasoningCapabilities('deepseek-flash', 'deepseek', { reasoning: true })
    expect(deepSeekCapability?.control).toBe('toggle-effort')
    expect(deepSeekCapability?.supportsToggle).toBe(true)
    expect(deepSeekCapability?.efforts).toEqual(['low', 'high', 'max'])
    expect(resolveNativeReasoningRequest('deepseek-flash', { enabled: true, effort: 'max' }, 'deepseek', { reasoning: true })).toMatchObject({
      enabled: true,
      thinking: { type: 'enabled' },
      reasoningEffort: 'max',
      omitTemperature: true,
    })
    expect(resolveNativeReasoningRequest('deepseek-flash', { enabled: false }, 'deepseek', { reasoning: true })).toMatchObject({
      enabled: false,
      thinking: { type: 'disabled' },
      omitTemperature: false,
    })
  })

  it('maps mandatory reasoning with no adjustable options to fixed control', () => {
    const mandatoryFixed: ModelCapabilities = { reasoning: true, reasoningMandatory: true }
    expect(getModelReasoningCapabilities('kimi-k2.7-code', 'kimi', mandatoryFixed)?.control).toBe('fixed')
    expect(formatNativeReasoningSetting('kimi-k2.7-code', { enabled: true }, 'kimi', mandatoryFixed)).toBe('fixed')
  })

  it('supports toggle-only and token-budget reasoning controls from discovered metadata', () => {
    const toggleOnly: ModelCapabilities = { reasoning: true, reasoningToggle: true }
    expect(getModelReasoningCapabilities('kimi-k2.6', 'kimi', toggleOnly)).toMatchObject({
      control: 'toggle',
      supportsToggle: true,
      efforts: [],
    })
    expect(resolveNativeReasoningRequest('kimi-k2.6', { enabled: false }, 'kimi', toggleOnly)).toMatchObject({
      enabled: false,
      thinking: { type: 'disabled' },
    })

    const budgetOnly: ModelCapabilities = { reasoning: true, reasoningSupportsMaxTokens: true }
    expect(getModelReasoningCapabilities('claude-haiku-4-5', 'anthropic', budgetOnly)).toMatchObject({
      control: 'budget',
      supportsToggle: true,
    })
    expect(resolveNativeReasoningRequest('claude-haiku-4-5', { enabled: true, budgetTokens: 16_384 }, 'anthropic', budgetOnly)).toMatchObject({
      enabled: true,
      thinking: { type: 'enabled', budget_tokens: 16_384 },
      omitTemperature: true,
    })
  })

  it('honors an explicit API declaration that reasoning is unavailable', () => {
    expect(getModelReasoningCapabilities('vendor/model', 'openai', { reasoning: false })).toBeNull()
  })

  it('honors gateway reasoning defaults and mandatory thinking', () => {
    const capabilities: ModelCapabilities = {
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
      reasoningDefaultEffort: 'high',
      reasoningDefaultEnabled: true,
      reasoningMandatory: true,
    }
    expect(getModelReasoningCapabilities('vendor/model', 'custom', capabilities)).toMatchObject({
      defaultEffort: 'high',
      defaultEnabled: true,
      supportsToggle: false,
    })
  })

  it('disables effort negotiation when the toggle is off', () => {
    const discovered: ModelCapabilities = {
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
      supportedParameters: ['reasoning_effort'],
    }
    expect(resolveNativeReasoningRequest('vendor/model', { enabled: false }, 'custom', discovered)).toMatchObject({ enabled: false })
  })

  it('plans adaptive thinking without a token budget or sampling temperature', () => {
    const discovered: ModelCapabilities = {
      reasoning: true,
      supportedParameters: ['adaptive_thinking'],
    }

    const capabilities = getModelReasoningCapabilities('claude-sonnet-4-5', 'custom', discovered)
    expect(capabilities).toMatchObject({ control: 'adaptive', omitTemperature: true })

    const request = resolveNativeReasoningRequest('claude-sonnet-4-5', { enabled: true }, 'custom', discovered)
    expect(request).toMatchObject({ enabled: true, omitTemperature: true, thinking: { type: 'adaptive' } })
    expect(request?.thinking).not.toHaveProperty('budget_tokens')
  })

  it('drops the thinking block entirely when adaptive reasoning is switched off', () => {
    const discovered: ModelCapabilities = {
      reasoning: true,
      supportedParameters: ['adaptive_thinking'],
    }
    const request = resolveNativeReasoningRequest('claude-sonnet-4-5', { enabled: false }, 'custom', discovered)
    expect(request).toMatchObject({ enabled: false, omitTemperature: false })
    expect(request?.thinking).toBeUndefined()
  })

  it('maps explicit reasoning metadata to provider wire controls across Anthropic, GLM, DeepSeek, Kimi, and custom gateways', () => {
    expect(getModelReasoningCapabilities('claude-sonnet-4-5', 'anthropic', { reasoning: true, reasoningToggle: true })).toMatchObject({
      control: 'adaptive',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'high',
      omitTemperature: true,
    })
    expect(getModelReasoningCapabilities('acme-messages-next', 'custom', {
      reasoning: true,
      supportedEndpoints: ['messages'],
    })).toMatchObject({
      control: 'adaptive',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })

    expect(getModelReasoningCapabilities('glm-4.5', 'glm', { reasoning: true })).toMatchObject({
      family: 'glm',
      control: 'toggle-effort',
      efforts: ['low', 'high', 'max'],
      preservesReasoningContent: true,
    })
    expect(getModelReasoningCapabilities('deepseek-reasoner', 'deepseek', { reasoning: true })).toMatchObject({
      family: 'deepseek',
      control: 'toggle-effort',
      efforts: ['low', 'high', 'max'],
    })
    expect(getModelReasoningCapabilities('kimi-k2', 'kimi', { reasoning: true })).toMatchObject({
      family: 'kimi',
      control: 'effort',
      efforts: ['low', 'high', 'max'],
      preservesReasoningContent: true,
    })
    expect(getModelReasoningCapabilities('custom-reasoner', 'custom', {
      reasoning: true,
      interleavedReasoningField: 'reasoning_content',
    })).toMatchObject({
      control: 'effort',
      preservesReasoningContent: true,
    })
  })
})
