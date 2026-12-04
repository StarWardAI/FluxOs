import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  createApiConfigProfile,
  createEmptyConfig,
  saveApiConfigProfile,
  setConfigValue,
  switchActiveApiConfig,
  type FluxAgentConfig,
} from './config'

const baseConfig: FluxAgentConfig = {
  provider: 'custom',
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-5.5',
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MAX_TOKENS,
  approvalPolicy: 'ask',
}

describe('setConfigValue', () => {
  it('uses a 200K compatibility default context window and 65,536 default maxTokens (SPEC-23)', () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(200_000)
    expect(DEFAULT_MAX_TOKENS).toBe(65_536)
    expect(createEmptyConfig().contextWindow).toBe(200_000)
    expect(createEmptyConfig().maxTokens).toBe(65_536)
  })

  it('stores positive integer fields as numbers', () => {
    const next = setConfigValue(baseConfig, 'contextWindow', '2048')

    expect(next.contextWindow).toBe(2048)
  })

  it('keeps custom model names valid for custom providers', () => {
    const next = setConfigValue(baseConfig, 'model', 'my-local-model')

    expect(next.model).toBe('my-local-model')
  })

  it('rejects invalid providers', () => {
    expect(() => setConfigValue(baseConfig, 'provider', 'unknown')).toThrow(/Invalid provider/)
  })

  it('rejects invalid URLs', () => {
    expect(() => setConfigValue(baseConfig, 'baseUrl', 'not a url')).toThrow(/Invalid baseUrl/)
  })

  it('rejects unknown keys', () => {
    expect(() => setConfigValue(baseConfig, 'debugMode', 'true')).toThrow(/Unknown config key/)
  })

  it('keeps request output within a discovered model ceiling', () => {
    const limited = { ...baseConfig, maxOutputTokens: 8192 }

    expect(() => setConfigValue(limited, 'maxTokens', '16384')).toThrow(/cannot exceed/)
    expect(setConfigValue(limited, 'maxTokens', '4096').maxTokens).toBe(4096)
  })

  it('accepts reasoning efforts advertised by a discovered model', () => {
    const discovered: FluxAgentConfig = {
      ...baseConfig,
      model: 'vendor/reasoning-model',
      modelCapabilities: {
        reasoning: true,
        reasoningEfforts: ['low', 'high'],
        supportedParameters: ['reasoning_effort'],
      },
    }
    const next = setConfigValue(discovered, 'reasoningEffort', 'high')

    expect(next.reasoning?.effort).toBe('high')
  })

  it('accepts current approval names', () => {
    const approval = setConfigValue(baseConfig, 'approvalPolicy', 'agent')

    expect(approval.approvalPolicy).toBe('agent')
  })

  it('stores capability profiles independently from approval policy', () => {
    const next = setConfigValue(baseConfig, 'capabilityProfile', 'danger-full-access')

    expect(next.capabilityProfile).toBe('danger-full-access')
    expect(next.approvalPolicy).toBe('ask')
    expect(() => setConfigValue(baseConfig, 'capabilityProfile', 'unbounded')).toThrow(/capabilityProfile/)
  })

  it('treats full approval as the complete-access preset', () => {
    const full = setConfigValue(baseConfig, 'approvalPolicy', 'full')
    const restricted = setConfigValue(full, 'capabilityProfile', 'workspace-write')

    expect(full).toMatchObject({
      approvalPolicy: 'full',
      capabilityProfile: 'danger-full-access',
    })
    expect(restricted).toMatchObject({
      approvalPolicy: 'agent',
      capabilityProfile: 'workspace-write',
    })
  })

})

describe('API config profiles', () => {
  it('can save and switch between multiple API profiles', () => {
    let config = createEmptyConfig()
    const openai = createApiConfigProfile({
      name: 'OpenAI main',
      provider: 'openai',
      apiKey: 'sk-openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.5',
    })
    const local = createApiConfigProfile({
      name: 'Local model',
      provider: 'custom',
      apiKey: 'local-key',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen-local',
    })

    config = saveApiConfigProfile(config, openai, true)
    config = saveApiConfigProfile(config, local, false)
    const switched = switchActiveApiConfig(config, local.id)

    expect(switched.activeApiConfigId).toBe(local.id)
    expect(switched.provider).toBe('custom')
    expect(switched.model).toBe('qwen-local')
    expect(switched.apiConfigs).toHaveLength(2)
  })
})
