import { describe, expect, it } from 'vitest'
import {
  clampRejectedMaxTokens,
  downgradeReasoningEffort,
  extractUnsupportedRequestParam,
  isReasoningEffortValueError,
  removeAnthropicCompatibleRequestParam,
  removeOpenAICompatibleRequestParam,
  setOpenAIPromptCacheLifetime,
  setOpenAIChatMaxTokens,
  shouldOmitSamplingTemperature,
  supportsSamplingTemperature,
} from './requestCompatibility'

describe('request compatibility', () => {
  it('extracts rejected and deprecated optional parameters', () => {
    expect(extractUnsupportedRequestParam('Unsupported parameter: reasoning_effort')).toBe('reasoning_effort')
    expect(extractUnsupportedRequestParam('"output_config" is deprecated')).toBe('output_config')
  })

  it('removes only the rejected reasoning field', () => {
    const body = {
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      output_config: { effort: 'high' },
    }

    expect(removeOpenAICompatibleRequestParam(body, 'output_config')).toBe(true)
    expect(body).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })
  })

  it('removes an unsupported reasoning summary without disabling effort', () => {
    const body = { reasoning: { effort: 'xhigh', summary: 'detailed' } }

    expect(removeOpenAICompatibleRequestParam(body, 'reasoning.summary')).toBe(true)
    expect(body).toEqual({ reasoning: { effort: 'xhigh' } })
  })

  it('removes unsupported Responses verbosity without leaving an empty text object', () => {
    const body = { text: { verbosity: 'low' }, stream: true }

    expect(removeOpenAICompatibleRequestParam(body, 'text.verbosity')).toBe(true)
    expect(body).toEqual({ stream: true })
  })

  it('uses explicit prompt_cache_options capabilities and removes them when unsupported', () => {
    const body: Record<string, unknown> = {}
    setOpenAIPromptCacheLifetime(body, 'gpt-5', {
      supportedParameters: ['prompt_cache_options'],
    })

    expect(body.prompt_cache_options).toEqual({ ttl: '30m' })
    expect(removeOpenAICompatibleRequestParam(body, 'prompt_cache_options.ttl')).toBe(true)
    expect(body).toEqual({})
  })

  it('applies 24h prompt_cache_retention across modern OpenAI reasoning and coding families without affecting unrelated models', () => {
    for (const model of [
      'gpt-4.1',
      'gpt-4.1-mini',
      'gpt-5',
      'gpt-5.1',
      'gpt-5.2',
      'gpt-5.4',
      'gpt-5.5',
      'openai/gpt-5-codex',
      'codex-mini-latest',
      'o3',
      'o3-mini',
      'o4-mini',
    ]) {
      const body: Record<string, unknown> = {}
      setOpenAIPromptCacheLifetime(body, model)
      expect(body, `expected 24h retention for ${model}`).toEqual({ prompt_cache_retention: '24h' })
    }

    for (const unrelated of ['gpt-4o', 'kimi-k2.5', 'deepseek-v4-pro', 'unlisted-fixture-model']) {
      const body: Record<string, unknown> = {}
      setOpenAIPromptCacheLifetime(body, unrelated)
      expect(body, `expected no retention field for ${unrelated}`).toEqual({})
    }
  })

  it('maps a bare unsupported verbosity field back to Responses text verbosity', () => {
    const body = { text: { verbosity: 'low' }, stream: true }

    expect(removeOpenAICompatibleRequestParam(body, 'verbosity')).toBe(true)
    expect(body).toEqual({ stream: true })
  })

  it('strips nested Anthropic cache controls without changing content', () => {
    const body: Record<string, unknown> = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] }],
    }

    expect(removeAnthropicCompatibleRequestParam(body, {}, 'cache_control')).toBe(true)
    expect(body).toEqual({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })
  })

  it('downgrades Anthropic 1h cache_control ttl back to standard ephemeral without losing prompt caching', () => {
    for (const err of [
      'Unsupported parameter: ttl',
      'system.0.cache_control.ttl: Extra inputs are not permitted',
      "Invalid value for ttl: '1h' is not supported on this proxy",
    ]) {
      const param = extractUnsupportedRequestParam(err)
      expect(param).toBeTruthy()
      const body: Record<string, unknown> = {
        system: [
          { type: 'text', text: 'static', cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: 'dynamic', cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
        tools: [{ name: 'read_file', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      }
      expect(removeAnthropicCompatibleRequestParam(body, {}, param!)).toBe(true)
      expect(body).toEqual({
        system: [
          { type: 'text', text: 'static', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'dynamic', cache_control: { type: 'ephemeral' } },
        ],
        tools: [{ name: 'read_file', cache_control: { type: 'ephemeral' } }],
      })
    }
  })

  it('detects invalid effort values and downgrades one level', () => {
    const body = { reasoning: { effort: 'max' } }
    expect(isReasoningEffortValueError('effort must be one of low, medium, high')).toBe(true)
    expect(downgradeReasoningEffort(body)).toEqual({ from: 'max', to: 'xhigh' })
    expect(body).toEqual({ reasoning: { effort: 'xhigh' } })
  })

  it('uses max_completion_tokens for Kimi, o-series, GPT >= 5, and Codex while keeping max_tokens for legacy/other models', () => {
    const body: Record<string, unknown> = {}
    expect(setOpenAIChatMaxTokens(body, 8192, 'kimi', 'kimi-k3')).toBe('max_completion_tokens')
    expect(body).toEqual({ max_completion_tokens: 8192 })
    expect(removeOpenAICompatibleRequestParam(body, 'max_completion_tokens')).toBe(true)
    expect(body).toEqual({ max_tokens: 8192 })

    for (const modernModel of ['o3', 'o4-mini', 'gpt-5', 'gpt-6.2-astra', 'openai/gpt-5.2-codex', 'codex-mini-latest']) {
      const mBody: Record<string, unknown> = {}
      expect(setOpenAIChatMaxTokens(mBody, 4096, 'openai', modernModel)).toBe('max_completion_tokens')
      expect(mBody).toEqual({ max_completion_tokens: 4096 })
    }

    for (const legacyOrOther of ['gpt-4o', 'gpt-4.1', 'deepseek-reasoner']) {
      const lBody: Record<string, unknown> = {}
      expect(setOpenAIChatMaxTokens(lBody, 4096, 'custom', legacyOrOther)).toBe('max_tokens')
      expect(lBody).toEqual({ max_tokens: 4096 })
    }
  })

  it('recognises the thinking-only temperature rejection from Anthropic gateways', () => {
    expect(extractUnsupportedRequestParam('temperature may only be set to 1 when thinking is enabled'))
      .toBe('temperature')
    expect(extractUnsupportedRequestParam('Temperature is fixed while reasoning is enabled'))
      .toBe('temperature')
    expect(extractUnsupportedRequestParam('model claude-opus-5-5 requires adaptive thinking'))
      .toBeNull()
  })

  it('omits default sampling temperature when reasoning is enabled unless explicitly configured on APIConfig, and heals thinking.signature / eager_input_streaming errors', () => {
    expect(shouldOmitSamplingTemperature({
      provider: 'deepseek',
      apiKey: 'k',
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-reasoner',
      modelCapabilities: { reasoning: true },
    })).toBe(true)

    expect(shouldOmitSamplingTemperature({
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://gateway.example.com/v1',
      defaultModel: 'qwen-qwq',
      reasoning: { enabled: true, effort: 'high' },
    })).toBe(true)

    expect(shouldOmitSamplingTemperature({
      provider: 'deepseek',
      apiKey: 'k',
      baseUrl: 'https://api.deepseek.com',
      defaultModel: 'deepseek-chat',
      reasoning: { enabled: true, effort: 'high' },
      temperature: 0.6,
    })).toBe(false)

    expect(extractUnsupportedRequestParam('messages.1.content.0: Invalid signature in thinking block'))
      .toBe('thinking.signature')
    const bodyWithSig: Record<string, unknown> = {
      messages: [{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'old thought', signature: 'bad_sig' },
          { type: 'text', text: 'kept answer' },
        ],
      }],
      tools: [{ name: 'read_file', eager_input_streaming: true }],
    }
    expect(removeAnthropicCompatibleRequestParam(bodyWithSig, {}, 'thinking.signature')).toBe(true)
    expect(bodyWithSig.messages).toEqual([{
      role: 'assistant',
      content: [{ type: 'text', text: 'kept answer' }],
    }])
    expect(removeAnthropicCompatibleRequestParam(bodyWithSig, {}, 'eager_input_streaming')).toBe(true)
    expect(bodyWithSig.tools).toEqual([{ name: 'read_file' }])
  })

  it('returns false from supportsSamplingTemperature when temperatureSupported: false or supportedParameters omits temperature, and omits default temperature when reasoning metadata is active', () => {
    expect(supportsSamplingTemperature({
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://relay.example/v1',
      defaultModel: 'claude-sonnet-4-5',
      modelCapabilities: { temperatureSupported: false },
    })).toBe(false)

    // Strictly requires 'temperature', not merely 'top_p'
    expect(supportsSamplingTemperature({
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://relay.example/v1',
      defaultModel: 'o3-mini',
      modelCapabilities: { supportedParameters: ['tools', 'top_p'] },
    })).toBe(false)

    expect(supportsSamplingTemperature({
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://relay.example/v1',
      defaultModel: 'gpt-4o',
      modelCapabilities: { supportedParameters: ['tools', 'temperature'] },
    })).toBe(true)

    expect(supportsSamplingTemperature({
      provider: 'custom',
      apiKey: 'k',
      baseUrl: 'https://relay.example/v1',
      defaultModel: 'acme-stranger-next',
      modelCapabilities: { tools: true, vision: true },
    })).toBe(true)

    expect(shouldOmitSamplingTemperature({
      provider: 'openai',
      apiKey: 'k',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5',
      modelCapabilities: { reasoning: true },
    })).toBe(true)

    // Without explicit reasoning config or metadata, temperature is not omitted by name-guessing
    expect(shouldOmitSamplingTemperature({
      provider: 'openai',
      apiKey: 'k',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5',
    })).toBe(false)
  })

  it('clamps rejected out-of-range max_tokens and distinguishes model_limit vs context_overflow', () => {
    const deepseekBody: Record<string, unknown> = { max_tokens: 256_000 }
    expect(clampRejectedMaxTokens(
      deepseekBody,
      'Invalid max_tokens value, the valid range of max_tokens is [1, 16384]',
    )).toEqual({ field: 'max_tokens', from: 256_000, to: 16_384, kind: 'model_limit' })
    expect(deepseekBody.max_tokens).toBe(16_384)

    const anthropicBody: Record<string, unknown> = {
      max_tokens: 131_072,
      thinking: { type: 'enabled', budget_tokens: 64_000 },
    }
    expect(clampRejectedMaxTokens(
      anthropicBody,
      'max_tokens: 131072 > 8192, which is the maximum allowed number of output tokens for this model',
    )).toEqual({ field: 'max_tokens', from: 131_072, to: 8_192, kind: 'model_limit' })
    expect(anthropicBody.max_tokens).toBe(8_192)
    expect((anthropicBody.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(8_192)
    expect((anthropicBody.thinking as { budget_tokens: number }).budget_tokens).toBeGreaterThanOrEqual(1_024)

    const openRouterBody: Record<string, unknown> = { max_completion_tokens: 65_536 }
    expect(clampRejectedMaxTokens(
      openRouterBody,
      'This model supports at most 32768 completion tokens',
    )).toEqual({ field: 'max_completion_tokens', from: 65_536, to: 32_768, kind: 'model_limit' })
    expect(openRouterBody.max_completion_tokens).toBe(32_768)

    const responsesBody: Record<string, unknown> = { max_output_tokens: 65_536 }
    expect(clampRejectedMaxTokens(
      responsesBody,
      'Invalid parameter: max_output_tokens must be less than or equal to 16384',
    )).toEqual({ field: 'max_output_tokens', from: 65_536, to: 16_384, kind: 'model_limit' })
    expect(responsesBody.max_output_tokens).toBe(16_384)

    const vllmOverflowBody: Record<string, unknown> = { max_tokens: 32_768 }
    expect(clampRejectedMaxTokens(
      vllmOverflowBody,
      "This model's maximum context length is 65536 tokens. However, you requested 74768 tokens (42000 in the messages, 32768 in the completion).",
    )).toEqual({ field: 'max_tokens', from: 32_768, to: 65_536 - 42_000 - 512, kind: 'context_overflow' })
    expect(vllmOverflowBody.max_tokens).toBe(23_024)

    const anthropicSumBody: Record<string, unknown> = { max_tokens: 65_536 }
    expect(clampRejectedMaxTokens(
      anthropicSumBody,
      "input length and `max_tokens` exceed context limit: 170000 + 65536 > 200000",
    )).toEqual({ field: 'max_tokens', from: 65_536, to: 200_000 - 170_000 - 512, kind: 'context_overflow' })

    // True prompt overflow (prompt alone leaves < 1024 tokens) returns null so context compaction handles it
    expect(clampRejectedMaxTokens(
      { max_tokens: 4_096 },
      "This model's maximum context length is 65536 tokens. However, you requested 69296 tokens (65200 in the messages, 4096 in the completion).",
    )).toBeNull()

    const genericBody: Record<string, unknown> = { max_tokens: 32_768 }
    expect(clampRejectedMaxTokens(
      genericBody,
      'Invalid request: max_tokens value is out of range for this deployment',
    )).toEqual({ field: 'max_tokens', from: 32_768, to: 16_384, kind: 'model_limit' })

    // Does not falsely match unsupported parameter name errors
    expect(clampRejectedMaxTokens(
      { max_completion_tokens: 8_192 },
      "Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead.",
    )).toBeNull()
  })
})
