import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES,
  ENDPOINT_CAPABILITY_CACHE_TTL_MS,
  applyCachedParamRemovals,
  clearEndpointCapabilityCache,
  getCachedReasoningEffortCeiling,
  orderProtocolsWithCache,
  recordAcceptedReasoningEffort,
  recordRejectedParam,
  recordWorkingProtocol,
} from './endpointCapabilityCache'
import { exchangeModelRequest, getModelProviderAdapter } from './modelProvider'
import type { ModelProtocol } from './modelProtocol'

describe('endpointCapabilityCache (SPEC-17)', () => {
  afterEach(() => {
    clearEndpointCapabilityCache()
    vi.useRealTimers()
  })

  it('normalizes provider, baseUrl, and model keys while isolating distinct models on shared gateways', () => {
    recordWorkingProtocol(
      { provider: 'custom', baseUrl: 'https://OneAPI.Example.com/', defaultModel: 'Claude-Sonnet-4-6' },
      'anthropic_messages',
    )

    const planned: ModelProtocol[] = ['openai_chat', 'openai_responses', 'anthropic_messages']
    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://oneapi.example.com/v1/', defaultModel: 'claude-sonnet-4-6' },
        planned,
      ),
    ).toEqual(['anthropic_messages', 'openai_chat', 'openai_responses'])

    // Original array is never mutated
    expect(planned).toEqual(['openai_chat', 'openai_responses', 'anthropic_messages'])

    // Different model on the same OneAPI gateway does not inherit protocol override
    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://oneapi.example.com/v1', defaultModel: 'gpt-4o-mini' },
        planned,
      ),
    ).toEqual(['openai_chat', 'openai_responses', 'anthropic_messages'])

    // Cached protocol absent from plannedProtocols is ignored cleanly
    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://oneapi.example.com', defaultModel: 'claude-sonnet-4-6' },
        ['openai_chat', 'openai_responses'],
      ),
    ).toEqual(['openai_chat', 'openai_responses'])
  })

  it('proactively strips cached rejected optional params per protocol without cross-protocol bleed', () => {
    const gatewayConfig = {
      provider: 'custom' as const,
      baseUrl: 'https://vllm.internal.local',
      defaultModel: 'qwen-coder-32b',
    }

    recordRejectedParam(gatewayConfig, 'openai_chat', 'parallel_tool_calls')
    recordRejectedParam(gatewayConfig, 'openai_chat', 'max_completion_tokens')
    recordRejectedParam(gatewayConfig, 'openai_responses', 'reasoning.encrypted_content')
    recordRejectedParam(gatewayConfig, 'anthropic_messages', 'cache_control.ttl')
    recordRejectedParam(gatewayConfig, 'anthropic_messages', 'anthropic-beta')

    // OpenAI Chat request gets parallel_tool_calls removed and max_completion_tokens converted to max_tokens
    const chatReq = {
      protocol: 'openai_chat' as const,
      headers: { Authorization: 'Bearer test' },
      body: {
        model: 'qwen-coder-32b',
        max_completion_tokens: 4096,
        tools: [{ type: 'function', function: { name: 'read_file' } }],
        tool_choice: 'auto',
        parallel_tool_calls: true,
        store: false,
      },
    }
    const chatRemoved = applyCachedParamRemovals(gatewayConfig, chatReq)
    expect(chatRemoved).toEqual(['parallel_tool_calls', 'max_completion_tokens'])
    expect(chatReq.body.parallel_tool_calls).toBeUndefined()
    expect(chatReq.body.max_completion_tokens).toBeUndefined()
    expect(chatReq.body.max_tokens).toBe(4096)
    expect(chatReq.body.store).toBe(false)

    // OpenAI Responses request only strips its own rejected params
    const responsesReq = {
      protocol: 'openai_responses' as const,
      headers: { Authorization: 'Bearer test' },
      body: {
        model: 'qwen-coder-32b',
        include: ['reasoning.encrypted_content'],
        parallel_tool_calls: true,
      },
    }
    expect(applyCachedParamRemovals(gatewayConfig, responsesReq)).toEqual(['reasoning.encrypted_content'])
    expect(responsesReq.body.include).toBeUndefined()
    expect(responsesReq.body.parallel_tool_calls).toBe(true)

    // Anthropic Messages request downgrades 1h cache_control.ttl and strips anthropic-beta header
    const anthropicReq = {
      protocol: 'anthropic_messages' as const,
      headers: { 'x-api-key': 'k', 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
      body: {
        model: 'qwen-coder-32b',
        system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      },
    }
    expect(applyCachedParamRemovals(gatewayConfig, anthropicReq)).toEqual(['cache_control.ttl', 'anthropic-beta'])
    expect(anthropicReq.headers['anthropic-beta']).toBeUndefined()
    expect(anthropicReq.body.system).toEqual([
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
    ])
  })

  it('expires cached endpoint capabilities after the 30-minute TTL', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))

    const config = { provider: 'custom' as const, baseUrl: 'https://gateway.example.com', defaultModel: 'model-a' }
    recordWorkingProtocol(config, 'anthropic_messages')
    recordRejectedParam(config, 'anthropic_messages', 'temperature')

    vi.advanceTimersByTime(ENDPOINT_CAPABILITY_CACHE_TTL_MS - 1)
    expect(orderProtocolsWithCache(config, ['openai_chat', 'anthropic_messages'])).toEqual([
      'anthropic_messages',
      'openai_chat',
    ])

    vi.advanceTimersByTime(1)
    expect(orderProtocolsWithCache(config, ['openai_chat', 'anthropic_messages'])).toEqual([
      'openai_chat',
      'anthropic_messages',
    ])
    const req = { protocol: 'anthropic_messages' as const, headers: {}, body: { model: 'model-a', temperature: 0.5 } }
    expect(applyCachedParamRemovals(config, req)).toEqual([])
    expect(req.body.temperature).toBe(0.5)
  })

  it('enforces the 128-entry LRU bound and preserves recently accessed entries', () => {
    expect(ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES).toBe(128)
    for (let i = 0; i < ENDPOINT_CAPABILITY_CACHE_MAX_ENTRIES; i += 1) {
      recordWorkingProtocol(
        { provider: 'custom', baseUrl: 'https://lru.example.com', defaultModel: `model-${i}` },
        'anthropic_messages',
      )
    }

    // Touch model-0 so model-1 becomes the least-recently-used entry
    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://lru.example.com', defaultModel: 'model-0' },
        ['openai_chat', 'anthropic_messages'],
      ),
    ).toEqual(['anthropic_messages', 'openai_chat'])

    // Insert 129th entry -> evicts model-1 while keeping model-0
    recordWorkingProtocol(
      { provider: 'custom', baseUrl: 'https://lru.example.com', defaultModel: 'model-128' },
      'anthropic_messages',
    )

    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://lru.example.com', defaultModel: 'model-0' },
        ['openai_chat', 'anthropic_messages'],
      ),
    ).toEqual(['anthropic_messages', 'openai_chat'])
    expect(
      orderProtocolsWithCache(
        { provider: 'custom', baseUrl: 'https://lru.example.com', defaultModel: 'model-1' },
        ['openai_chat', 'anthropic_messages'],
      ),
    ).toEqual(['openai_chat', 'anthropic_messages'])
  })

  it('learns accepted downgraded reasoning effort ceiling after 400 retry and proactively clamps subsequent turns (SPEC-23)', async () => {
    const config = {
      provider: 'custom' as const,
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      defaultModel: 'gpt-6.2-astra',
      reasoning: { enabled: true, effort: 'max' as const },
      modelCapabilities: { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] as const },
    }

    const responsesAdapter = getModelProviderAdapter('openai_responses')
    const turn1Prepared = responsesAdapter.prepare({
      config: { ...config, modelCapabilities: { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
      model: null,
      settings: {},
      systemPrompt: 'system',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'solve' }],
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ck',
    })
    expect(turn1Prepared.body.reasoning).toEqual({ effort: 'max', summary: 'detailed' })

    const turn1SentEfforts: string[] = []
    const sendTurn1 = vi.fn(async (_req, serialized: string) => {
      const parsed = JSON.parse(serialized)
      const effort = parsed.reasoning?.effort
      turn1SentEfforts.push(effort)
      if (effort === 'max' || effort === 'xhigh') {
        return {
          success: false,
          status: 400,
          error: `Invalid reasoning.effort '${effort}': allowed values are low, medium, high`,
        }
      }
      return { success: true, data: '' }
    })

    await exchangeModelRequest(responsesAdapter, turn1Prepared, {
      streamId: 301,
      callbacks: {},
      send: sendTurn1,
    })
    expect(turn1SentEfforts).toEqual(['max', 'xhigh', 'high'])
    expect(getCachedReasoningEffortCeiling(config, 'openai_responses')).toBe('high')
    expect(getCachedReasoningEffortCeiling(config, 'openai_chat')).toBeUndefined()

    // Turn 2 clamps reasoning.effort from 'max' -> 'high' before sending, hitting 0 HTTP 400s!
    const turn2Prepared = responsesAdapter.prepare({
      config: { ...config, modelCapabilities: { reasoning: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
      model: null,
      settings: {},
      systemPrompt: 'system',
      messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'next turn' }],
      tools: [],
      externalTools: [],
      traceHeaders: {},
      promptCacheKey: () => 'ck',
    })
    const turn2SentEfforts: string[] = []
    const sendTurn2 = vi.fn(async (_req, serialized: string) => {
      turn2SentEfforts.push(JSON.parse(serialized).reasoning?.effort)
      return { success: true, data: '' }
    })
    await exchangeModelRequest(responsesAdapter, turn2Prepared, {
      streamId: 302,
      callbacks: {},
      send: sendTurn2,
    })
    expect(sendTurn2).toHaveBeenCalledTimes(1)
    expect(turn2SentEfforts).toEqual(['high'])

    // Direct clamping across reasoning_effort and output_config.effort
    recordAcceptedReasoningEffort(config, 'openai_chat', 'medium')
    recordAcceptedReasoningEffort(config, 'anthropic_messages', 'high')

    const chatReq = {
      protocol: 'openai_chat' as const,
      headers: {},
      body: { model: 'gpt-6.2-astra', reasoning_effort: 'xhigh' },
    }
    applyCachedParamRemovals(config, chatReq)
    expect(chatReq.body.reasoning_effort).toBe('medium')

    const anthropicReq = {
      protocol: 'anthropic_messages' as const,
      headers: {},
      body: { model: 'gpt-6.2-astra', output_config: { effort: 'max' } },
    }
    applyCachedParamRemovals(config, anthropicReq)
    expect(anthropicReq.body.output_config).toEqual({ effort: 'high' })
  })
})
